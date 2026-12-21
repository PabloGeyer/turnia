# @turnia/worker

Proceso BullMQ de Turnia. Se conecta a Redis, ejecuta los workers de las colas
la cola de ejemplo `ejemplo` (devuelve `{ recibido: mensaje }`) y la cola `pagos`
(Mercado Pago, ver abajo), y expone un healthcheck HTTP y el webhook de Mercado Pago.

## Variables de entorno

| Variable | Descripción | Por defecto |
|---|---|---|
| `REDIS_URL` | URL de Redis. Obligatoria en producción. | `redis://localhost:6379` (fuera de producción) |
| `WORKER_HEALTH_PORT` | Puerto del healthcheck (entero 1-65535). | `3001` |
| `WORKER_HEALTH_HOST` | Interfaz donde escucha el healthcheck. `0.0.0.0` sirve para contenedores; usa `127.0.0.1` para exponerlo solo en local. | `0.0.0.0` |
| `WORKER_DATABASE_URL` | Postgres con un login que tenga `GRANT turnia_worker` (mínimo privilegio, ver `packages/db/README.md` "Pagos"). Obligatoria en producción. Fuera de producción cae a `DATABASE_URL` (superusuario local: **no** limita permisos; solo desarrollo). | — |
| `PAGOS_TOKENS_KEY` | Clave AES-256 (32 bytes en base64, `openssl rand -base64 32`) con la que se descifran los tokens de `mp_cuenta`. La misma que usa `apps/web`. Obligatoria en producción; en desarrollo, si falta, los pagos quedan **desactivados** con un aviso. | — |
| `MP_WEBHOOK_SECRET` | Secreto del webhook de Mercado Pago (verifica `x-signature`). Obligatoria en producción; sin ella el endpoint responde `503` (falla cerrado). | — |
| `MP_CLIENT_ID` / `MP_CLIENT_SECRET` | Credenciales de la app de MP. Si faltan **ambas**, se usa el proveedor simulado y se avisa en el arranque (nunca simula ser real). | — |
| `WEBHOOK_MAX_BYTES` | Tope del cuerpo del webhook. | `65536` |
| `MP_NOTIFICATION_URL` | URL pública https del webhook (`https://<host>/webhooks/mercadopago`): se manda a MP como `notification_url` de cada link de pago. Obligatoria en producción, donde además debe ser https y terminar en `/webhooks/mercadopago` (un typo dejaría los pagos sin aviso); fuera de producción cae a `http://localhost:<WORKER_HEALTH_PORT>/webhooks/mercadopago`. | — |

## Healthcheck

`GET /health` → `200 {"status":"ok","redis":"ok"}` si Redis responde a PING;
`503 {"status":"error","redis":"down"}` si no. Si Redis no contesta en 2 s (o está caído), responde `503` sin esperar: el ping usa una conexión dedicada que falla rápido y no acumula comandos. Cualquier otra ruta → `404`.

## Pagos (Fase 4 · T5)

Cola BullMQ `pagos` (mismo proceso, mismo servidor HTTP que `/health`).

**`POST /webhooks/mercadopago`** (público, sin autenticación de sesión; lo protege la firma). Orden: cuerpo crudo con tope
(64 KB → `413`) → JSON y forma con Zod (`type`/`topic`, `data.id`; `400`) → `x-signature` + `x-request-id` con
`verificarFirmaMP` y `MP_WEBHOOK_SECRET` (`401 {"status":"unauthorized"}` sin detalles; `ts` fuera de 5 min = replay) →
`registrarWebhookEvento` (clave = hash de `claveIdempotencia("mercadopago","payment","<data.id>/<x-request-id>/<user_id>")`: el `user_id` del cuerpo
no está firmado, así que forma parte de la clave y un reenvío capturado con otro `user_id` es otro evento que no "quema" el real) →
encola el job con `jobId` = esa clave (las entregas repetidas se colapsan; la reentrega de un evento **fallido** usa `<clave>-r<n>`) → `200`. Si registrar o encolar falla responde
`500` para que MP reintente; una entrega ya procesada responde `200` sin encolar. Tipos que no son `payment`: `200`
sin efecto. Del cuerpo solo se usan los ids (`data.id` y `user_id`, este último únicamente para elegir con qué cuenta
consultar): el pago **siempre** se consulta a MP.

**Jobs** (un único Worker, despacha por nombre):

| Job | Cuándo | Qué hace |
|---|---|---|
| `procesar-pago` | por webhook | Busca los negocios que conectaron esa cuenta (`user_id` → `mp_cuenta`; la misma cuenta puede estar en varios negocios: se consulta con el token de uno, probando el siguiente si ese token ya no sirve), descifra el token (lo renueva con el proveedor si vence en < 5 min y guarda el cifrado nuevo, bajo lock de fila), `consultarPago` y, si está `aprobado`, `confirmarPago` con el monto y la fecha de aprobación que informa MP. El turno sale de `external_reference` = `referenciaExterna(negocioId, turnoId)` = `"<negocioId>:<turnoId>"` (el link lo crea `crear-link-sena` con esa referencia; el negocio que se confirma es el de la referencia y debe ser uno de los que conectaron esa cuenta; si no, falla permanente `referencia_invalida`). Cierra el `webhook_evento` con el resultado (`confirmado`, `tardio`, `ya_procesado`, `pago_distinto`, `monto_invalido`, `no_aprobado`, o el código del fallo). |
| `crear-link-sena` | lo encola `apps/web` al reservar con seña (`reservarConSenaYEncolar`) | Crea el link de pago de la seña (S1, S5). El worker es el único con acceso a los tokens: carga el pago (monto, plazo = `turno.vence_at`, nombres de negocio y servicio; nada de eso viaja en el job, que solo lleva `negocioId` y `pagoId`), descifra o renueva el token del negocio y llama a `proveedor.crearLinkDePago` con `external_reference = referenciaExterna(negocioId, turnoId)` (de `@turnia/core`), `notification_url = MP_NOTIFICATION_URL`, `venceAt` y `X-Idempotency-Key = turnia-link-<pagoId>`; guarda preferencia + link con `registrarLinkDePago`. Idempotente: con link ya guardado no llama a MP; el `jobId` es estable por pago y dos ejecuciones a la vez terminan con una sola preferencia. Sin cuenta de MP conectada marca el pago `mp_no_conectado` (el panel lo dice y el turno vence normal); un error permanente de MP (o transitorio en el último de 6 intentos) deja su código en `pago.link_error`; un pago que ya trae una preferencia pero ningún link (estado imposible para `turnia_app`, que no puede escribirla) queda marcado `preferencia_huerfana` en vez de darse por hecho. |
| `reconciliar-webhooks` | cada 5 min | Un evento cuyos reintentos se agotaron queda **`fallido`** (no `procesado`): MP puede no volver a mandarlo y el cliente pudo pagar. Este job re-encola los fallidos vencidos (`reclamarWebhooksFallidos`) con backoff 5 min → 10 → 20… tope 6 h, durante 72 h desde que llegaron; la reentrega de MP también los reprocesa de inmediato. Pasadas las 72 h registra una sola vez `pago.webhook_abandonado` (solo el id del evento, un hash: sin datos del cliente) para que alguien revise el pago en MP. |
| `encolar-links-pendientes` | cada 60 s | Red de seguridad de `crear-link-sena`: si al reservar Redis estaba caído, el pago `pendiente` quedaría sin link hasta vencer. Busca (`listarPagosSinLink`) los pagos pendientes sin link ni error, de más de 1 minuto, con el turno `pendiente_sena` y plazo por delante, y encola `crear-link-sena` con el **mismo** `jobId` (`link-sena-<pagoId>`): un pago que ya tiene job en la cola se colapsa y nunca tiene dos preferencias. Un fallo de la cola se loguea (`pago.links_pendientes_error`, solo el id del pago) y se reintenta a la pasada siguiente. |
| `vencer-pendientes` | cada 60 s | `vencerPendientes` en lotes de 100 hasta vaciar: cancela las señas vencidas y libera el horario (S6). |
| `reembolsos` | cada 30 s y apenas hay un reembolso debido (pago tardío/duplicado/monto distinto) | Para cada pago `reembolso_pendiente`, `proveedor.reembolsar` con `X-Idempotency-Key` = `turnia-reembolso-<pagoId>-a<n>` con `n = reembolso_rechazos + 1`: la clave **rota solo tras un rechazo definitivo de MP** (respuesta `rechazado`; MP guarda esa respuesta bajo la clave y la repetiría) y **se repite tras un error transitorio** (red, rate limit, timeout, respuesta ilegible), porque la petición pudo haber llegado y con la misma clave MP no reembolsa dos veces (tampoco ante un crash entre la respuesta y el registro, ni con dos corridas a la vez) y `registrarReembolso` (S7, S8: cancelaciones del negocio llegan acá). |
| `reintentar-reembolsos` | cada 60 s | `reintentarReembolsosFallidos`: reintenta hasta 5 intentos; al agotarse registra la alerta `pago.reembolso_agotado` (solo `pagoId`, `negocioId`, `intentos`) una vez por proceso y no reintenta más. |

**Reintentos de `procesar-pago`**: 6 intentos con backoff exponencial (2 s base) solo para errores transitorios (`red`,
`rate_limit`, pago aún no visible en MP, errores de base). Los permanentes (token inválido, referencia que no
corresponde, cuenta desconocida, monto inválido…) cierran el evento con su código y no reintentan. Agotados los intentos
el evento queda `fallido` (`resultado = reintentos_agotados`, NO cerrado: ver `reconciliar-webhooks`) y se loguea `pago.webhook_agotado`.

**Logs**: una línea JSON por evento (`{"evento":"pago.…", …}`) con ids y códigos cortos; nunca tokens, nombres ni teléfonos.
**Modo simulado**: sin `MP_CLIENT_ID`/`MP_CLIENT_SECRET` el proveedor es el falso (`crearProveedorPagosFalso`), con aviso
al iniciar. **Concurrencia**: confirmar, vencer y reembolsar comparten el orden de locks de `@turnia/db`; el pago se
confirma con la fecha de aprobación de MP, así un pago a tiempo procesado tarde (cola atrasada) no se pierde: si el turno
ya se liberó, queda en reembolso.

## Ejecutar en local

```bash
docker compose up -d redis
pnpm --filter @turnia/worker dev
curl localhost:3001/health
```

Se detiene con SIGTERM/SIGINT (cierra worker, servidor de health y Redis, salida 0). Si el cierre ordenado no termina en 10 s (por ejemplo Redis caído), fuerza el cierre y sale con código 1.

## Tests

Requieren Redis y Postgres (`docker compose up -d redis postgres`); los de pagos crean su propia base y roles de prueba.

```bash
pnpm --filter @turnia/worker test
```
