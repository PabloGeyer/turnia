# @turnia/worker

Proceso BullMQ de Turnia. Se conecta a Redis, ejecuta los workers de las colas
la cola de ejemplo `ejemplo` (devuelve `{ recibido: mensaje }`), la cola `pagos`
(Mercado Pago, ver abajo) y la cola `whatsapp` (el bot, ver "WhatsApp"), y expone un healthcheck HTTP y los webhooks de Mercado Pago y de WhatsApp.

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
| `WHATSAPP_TOKENS_KEY` | Clave AES-256 (32 bytes en base64) con la que se descifran los tokens de `wa_cuenta`. **Clave propia, distinta de `PAGOS_TOKENS_KEY`** (rotar o filtrar una no compromete a la otra); la misma que usa `apps/web` al guardarlos. Obligatoria en producción; en desarrollo, si falta, el webhook y el bot quedan **desactivados** con un aviso. | — |
| `WA_APP_SECRET` | App secret de Meta: verifica `X-Hub-Signature-256`. Obligatoria en producción; sin ella `POST /webhooks/whatsapp` responde `503` (falla cerrado). Con `WA_APP_ID` activa el proveedor real. | — |
| `WA_VERIFY_TOKEN` | Token del handshake `GET /webhooks/whatsapp` (se compara en tiempo constante). Obligatoria en producción; sin ella el handshake responde `403`. | — |
| `WA_APP_ID` | App ID de Meta. Real solo con **ambas** `WA_APP_ID` y `WA_APP_SECRET`; si no, WhatsApp simulado con aviso. En producción el worker **no arranca** con WhatsApp simulado (diría «enviado» sin enviar). | — |
| `BOT_DATABASE_URL` | Postgres con un login que tenga `GRANT turnia_app`: con él el bot ejecuta el motor de turnos (reservar, reprogramar, cancelar, leer la config) como el usuario Bot del negocio, bajo RLS. Obligatoria en producción; fuera de producción cae a `DATABASE_URL` (superusuario local: no limita permisos). | — |
| `DEEPSEEK_API_KEY` / `GROQ_API_KEY` | Modelo del bot y transcripción de audios. Sin ellas se usan los falsos y se avisa en el arranque (el modelo falso contesta «modo de prueba»: no usarlo con clientes reales). | — |
| `WA_AUDIO_MAX_BYTES` | Tope de un audio de cliente (se descarga entero **en memoria**). | `4194304` |
| `WA_TEMPLATE_LINK_SENA` / `WA_TEMPLATE_TURNO_CONFIRMADO` / `WA_TEMPLATE_IDIOMA` | Nombres de las plantillas aprobadas por Meta (y su idioma) para escribirle al cliente **fuera de la ventana de 24 h**. Sin nombre no se manda nada fuera de la ventana (se loguea `wa.fuera_de_ventana_sin_plantilla`): nunca texto libre. Parámetros del cuerpo: link de seña = `{{1}}` monto en pesos, `{{2}}` link; turno confirmado = `{{1}}` servicio, `{{2}}` «viernes 15:30». | idioma `es_AR` |
| `BOT_IA_TIMEOUT_MS` | Plazo de cada llamada al modelo o a la transcripción (1 s–10 min). | `60000` |
| `BOT_MAX_TURNOS_HORA_CONVERSACION` / `BOT_MAX_TURNOS_HORA_NEGOCIO` | Turnos del bot por hora. Al pasarse el de la conversación, esta se deriva a una persona (`limite_de_uso`); al pasarse el del negocio, los mensajes esperan (la red de seguridad los retoma). | `20` / `300` |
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

## WhatsApp (Fase 5 · T5)

Cola BullMQ `whatsapp` (mismo proceso y servidor HTTP que `/health`). Sin `WHATSAPP_TOKENS_KEY` (solo en desarrollo) el módulo queda apagado.

**`GET /webhooks/whatsapp`**: handshake de Meta. `hub.mode=subscribe` y `hub.verify_token` igual a `WA_VERIFY_TOKEN` (en tiempo constante) → `200` con `hub.challenge` en `text/plain` (solo `[A-Za-z0-9_-]`, hasta 200); cualquier otra cosa → `403` sin eco.

**`POST /webhooks/whatsapp`** (público; lo protege la firma). Orden: cuerpo **crudo** con tope (256 KB → `413`) → `X-Hub-Signature-256` con `WA_APP_SECRET` sobre los bytes crudos, con `verificarFirmaMeta` (`401 {"status":"unauthorized"}` sin detalles; sin secreto `503`) → JSON y forma (`parsearWebhook`, `400`) → por cada evento:
- **mensaje**: el negocio sale del `phone_number_id` (`wa_cuenta`; número desconocido → se ignora con `200` y se loguea `wa.numero_desconocido`); el teléfono (`wa_id`) se normaliza a E.164 (`normalizarTelefonoAR`: `5491155550000` y `541155550000` son el mismo cliente); `registrarMensajeEntrante` (idempotente por `wa_message_id`: crea cliente y conversación, mueve la ventana de 24 h, el reloj de Meta nunca la adelanta) y se encola **un job por mensaje** con `jobId = atender-<mensajeId>` (una reentrega se colapsa; también se vuelve a encolar si el primer intento perdió el job). Con la conversación en `humano` no se encola: el mensaje queda atendido (no se contesta al devolver el control al bot). Un teléfono inválido o un texto vacío se descartan con log; no tiran el resto del lote.
- **estado de entrega** (`sent/delivered/read/failed`): `estado_envio` solo avanza (enviado → entregado → leído; nunca retrocede ni pisa un cancelado). Un fallo se loguea solo con el código de Meta.
Si la base o la cola fallan responde `500` (Meta reintenta; todo es idempotente). El 200 no espera al modelo.
El job lleva **solo ids** (nunca texto, teléfono ni nombre del cliente); un audio lleva además el id opaco del archivo en Meta y su mime.

**Jobs** (un único Worker, despacha por nombre):

| Job | Cuándo | Qué hace |
|---|---|---|
| `atender-conversacion` | por mensaje entrante | Con un **candado Redis por conversación** (los mensajes de un mismo cliente se atienden de a uno y en orden; las conversaciones distintas, en paralelo; un job que encuentra el candado ocupado se reprograma sin gastar un intento): (1) termina de enviar respuestas guardadas y sin enviar (más viejas de 10 min se cancelan); (2) si una persona tiene la conversación (`humano`) no contesta y marca los entrantes atendidos; (3) **audio**: descarga con tope (`WA_AUDIO_MAX_BYTES`), transcribe (Groq o falso) **en memoria** y guarda la transcripción como texto del mensaje (si no se puede: pide que lo escriba); imágenes y otros tipos: aviso fijo; (4) con todo lo pendiente ya legible corre `botNegocio` **una vez** (una ráfaga = una respuesta) con la config (`leerConfig` como usuario Bot), los últimos 20 mensajes, los turnos futuros del cliente y la hora; (5) guarda la respuesta marcando los entrantes atendidos **en la misma transacción**, y recién entonces la manda. |
| `enviar-link-sena` | lo encola `crear-link-sena` cuando guarda el link (y el bot, si la reserva no trajo el link a tiempo) | Manda `mensajeLinkSena` como mensaje propio. Espera (reintenta con backoff) a que el link exista; si el pago ya no está pendiente no manda nada. |
| `enviar-confirmacion` | lo encola `procesar-pago` cuando `confirmarPago` da `confirmado` | «✅ Listo, viernes 15:30. ¡Te esperamos!» (si el turno está a más de 6 días, con la fecha). |
| `enviar-mensaje-persona` | lo encola `apps/web` al contestar desde la bandeja (payload `{ negocioId, mensajeId }`, `jobId = persona-<mensajeId>`, 6 intentos con backoff de 2 s) | Envía el texto ya guardado (`pendiente`) con el token del negocio y deja el estado. Cliente borrado (texto borrado) → `cancelado`. |
| `reanudar-pendientes` | cada 30 s | Red de seguridad: reencola conversaciones con entrantes sin atender o respuestas sin enviar (entre 30 s y 15 min de antigüedad) y mensajes de personas `pendiente` sin job (Redis caído al encolar). |

**El bot actúa solo a través del motor.** `EjecutorTools` (`src/whatsapp/ejecutor.ts`) corre con el login `BOT_DATABASE_URL` (`turnia_app`) bajo `withTenant` como el usuario Bot del negocio (`asegurarUsuarioBot`): consultar disponibilidad, `reservarConSena` (+ `crear-link-sena`; espera unos segundos el link para mandarlo en la misma charla), reprogramar, cancelar, `consultarInfo` (de `config.info`) y derivar. **El Bot es staff y el motor lo deja tocar cualquier turno del negocio: el ejecutor solo deja reprogramar o cancelar turnos cuyo `cliente_id` es el del cliente de la conversación** (otro cliente u otro negocio → `turno_no_encontrado`; sin `turnoId` y con varios turnos → `turno_ambiguo`). Solo se reprograma un turno `reservado` (uno que espera la seña se cancela). Mapeo de errores: `horario_ocupado`, `sin_disponibilidad`, `link_pendiente`, `turno_no_encontrado`, `fuera_de_politica`, `error_interno`. `derivarAPersona` se aplica **después** de guardar la despedida (el guard de la base prohíbe escribir pausado).

**Envío** (`src/whatsapp/enviar.ts`): (1) fuera de la ventana de 24 h → plantilla aprobada si hay una configurada (`WA_TEMPLATE_*`); si no, **no se manda nada** y se loguea el motivo; (2) `registrarMensajeSaliente` (guard bot ↔ persona, ventana y **clave de idempotencia** `claveEnvio`: `resp-<último entrante>`, `link-<pago>`, `confirmacion-<turno>`, `aviso-<entrante>`) y solo con `enviar: true` se llama a WhatsApp: si una persona tomó la conversación mientras el modelo pensaba, el bot **no escribe**; (3) token descifrado con `WHATSAPP_TOKENS_KEY`, envío y `marcarEstadoEnvio`. Un error transitorio de Meta (red, límite) deja el mensaje `pendiente` y reintenta (5 intentos, backoff de 2 s) **sin volver a llamar al modelo ni mandar dos veces**; uno permanente (token inválido, número inválido, plantilla inválida, fuera de ventana) lo deja `fallido`. El link de la seña y el «✅ Listo» comparten clave con su aviso tardío: el cliente nunca los recibe dos veces. Un fallo del bot en el último intento le manda un aviso fijo y deriva a una persona. **Avisos del sistema.** El link de la seña y el «✅ Listo» no son chat: se guardan con autor `sistema` (migración 0018) y salen **aunque una persona tenga la conversación** (con la misma ventana de 24 h: fuera de ella, plantilla), con las mismas claves de idempotencia (`link-<pago>`, `confirmacion-<turno>`); la bandeja los muestra como «Aviso automático». El guard de la base sigue bloqueando el chat del autor `bot` en `humano`.

**Plazos y candado.** Cada llamada al modelo y a la transcripción tiene un plazo (`BOT_IA_TIMEOUT_MS`, 60 s por defecto): vencido, el turno se reintenta (o, en el último intento, avisa y deriva) y el ejecutor de tools se niega a actuar con una respuesta tardía. El candado de la conversación se renueva mientras el job vive; si se pierde (vence o lo borran) el turno se corta **antes de guardar o enviar** (`wa.job_candado_perdido`) y el siguiente intento lo rehace. Los avisos tardíos usan un `jobId` único (la idempotencia es la `claveEnvio`). Ningún error inesperado llega crudo a `failedReason` ni a los logs: se reduce a un código (`error_interno`, `wa_red`…).

**Límites aceptados.** (A7) El registro del estado de Embedded Signup vive en memoria del proceso web: con más de una instancia el `state` de un alta puede caer en otra y fallar (se reintenta). (A8) El envío de un mensaje de persona confía en la validación al guardarlo (sesión, negocio, ventana de 24 h, trigger de la base) y en el error de Meta si la ventana se cerró en el medio; el worker no la revalida.

**Borrado de cliente (S9).** El worker no escribe archivos: el audio vive en memoria durante el job y la transcripción solo en `mensaje.contenido`, que `borrarCliente` borra. Redis guarda solo ids (jobs) y contadores; los logs, solo ids y códigos (nunca texto, transcripciones, audios, teléfonos, nombres ni tokens). **Fuera de este sistema**: el texto de los mensajes y los audios se envían al proveedor del modelo (DeepSeek) y al de transcripción (Groq) para atender a cada cliente; esos proveedores pueden conservarlos según sus propias políticas y Turnia no puede borrarlos: hay que informarlo en la política de privacidad y revisar la retención de cada proveedor.

**Modo simulado**: sin `WA_APP_ID`/`WA_APP_SECRET`, `DEEPSEEK_API_KEY` o `GROQ_API_KEY` se usan los proveedores falsos y se avisa en el arranque (en producción no se arranca con WhatsApp simulado).

**Qué no está probado en vivo**: nada de lo que habla con Meta (sin Business ni número, S10); los tests usan el proveedor simulado.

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
