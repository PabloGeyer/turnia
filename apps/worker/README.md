# @turnia/worker

Proceso BullMQ de Turnia. Se conecta a Redis, ejecuta los workers de las colas
la cola de ejemplo `ejemplo` (devuelve `{ recibido: mensaje }`), la cola `pagos`
(Mercado Pago, ver abajo) y la cola `whatsapp` (el bot, ver "WhatsApp", y el panel y las alertas, ver "Panel y alertas"), y expone un healthcheck HTTP y los webhooks de Mercado Pago y de WhatsApp.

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
| `ALERTAS_CODIGO_SECRET` / `WA_TEMPLATE_RECORDATORIO` / `WA_TEMPLATE_VERIFICACION` / `WA_TEMPLATE_ALERTA_*` / `PANEL_*` | Fase 6: ver «Panel y alertas (Fase 6 · T4)». `ALERTAS_CODIGO_SECRET` es obligatoria en producción. | — |
| `MP_NOTIFICATION_URL` | URL pública https del webhook (`https://<host>/webhooks/mercadopago`): se manda a MP como `notification_url` de cada link de pago. Obligatoria en producción, donde además debe ser https y terminar en `/webhooks/mercadopago` (un typo dejaría los pagos sin aviso); fuera de producción cae a `http://localhost:<WORKER_HEALTH_PORT>/webhooks/mercadopago`. | — |

## Producción: imagen Docker y validación de arranque

- **Imagen:** `docker build -f apps/worker/Dockerfile -t turnia-worker .` (contexto = raíz del repo): multi-stage, solo dependencias de producción (`pnpm deploy --prod`), usuario no root, `NODE_ENV=production`, `HEALTHCHECK` sobre `/health`. La misma imagen corre el job de migraciones de `docker-compose.prod.yml` (`node node_modules/@turnia/db/dist/migrate.js`, con `MIGRATOR_DATABASE_URL`).
- **Validación al arrancar** (`src/arranque.ts`, solo con `NODE_ENV=production`): `exigirEntornoProduccion("worker")` revisa de una vez `REDIS_URL`, `WORKER_DATABASE_URL`, `BOT_DATABASE_URL`, `PAGOS_TOKENS_KEY`, `WHATSAPP_TOKENS_KEY` (distinta de la de pagos), `ALERTAS_CODIGO_SECRET`, `MP_WEBHOOK_SECRET`, `MP_NOTIFICATION_URL`, `WA_APP_ID`, `WA_APP_SECRET` y `WA_VERIFY_TOKEN`, y termina con UN mensaje que lista los nombres que faltan o están mal (nunca valores). Después verifica que los logins de `WORKER_DATABASE_URL` y `BOT_DATABASE_URL` no sean superusuario ni `BYPASSRLS` y, si lo son, no arranca. Manual completo: `docs/DEPLOY.md`.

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

## Panel y alertas (Fase 6 · T4)

Todo corre en la cola `whatsapp` (mismo Worker, mismos `deps`: WhatsApp del negocio, base `turnia_worker`, base `turnia_app` como usuario Bot, Redis, modelo) y sin `WHATSAPP_TOKENS_KEY` (solo en desarrollo) queda apagado. Código en `src/panel/` (más `src/whatsapp/botones.ts`). Specs: S1, S3, S4, S6–S9.

**Variables nuevas.**

| Variable | Descripción | Por defecto |
|---|---|---|
| `ALERTAS_CODIGO_SECRET` | Secreto (≥ 16 caracteres) del HMAC-SHA256 del código de verificación del celular del dueño. **El mismo valor que `apps/web`** (la web confirma; el worker genera). **Obligatorio en producción: el worker no arranca sin él.** Fuera de producción, sin él, el job solo funciona con `NODE_ENV` `development`/`test` (secreto fijo de desarrollo); con otro `NODE_ENV` falla con `secreto_faltante` sin tocar la base. La base nunca lo ve. | — |
| `WA_TEMPLATE_RECORDATORIO` | Plantilla del recordatorio del día anterior, **con dos botones de respuesta rápida «Confirmo» y «Cancelar» (en ese orden)**. Cuerpo: `{{1}}` servicio, `{{2}}` día y hora («lunes 15:00»), `{{3}}` negocio. Sin ella el recordatorio **no se manda** (ni se reclama). | — |
| `WA_TEMPLATE_VERIFICACION` | Código de verificación del celular (plantilla de autenticación o utilidad). Cuerpo: `{{1}}` = el código de 6 dígitos. | — |
| `WA_TEMPLATE_ALERTA_SENA` / `_CANCELADO` / `_ALGO_MAL` / `_RESUMEN_DIARIO` / `_RESUMEN_SEMANAL` | Plantillas de utilidad de cada alerta al dueño, para escribirle **fuera de la ventana de 24 h**. Cuerpo: `{{1}}` = el texto del aviso en una sola línea (los saltos de línea de los resúmenes se vuelven « · »). Dentro de la ventana va texto libre. | — |
| `PANEL_RECORDATORIOS_MS` / `PANEL_ALERTAS_MS` / `PANEL_RESUMENES_MS` / `PANEL_AUTOCOMPLETAR_MS` | Período de cada barrido (ms). | `300000` / `30000` / `300000` / `300000` |
| `PANEL_VENTANA_EVENTOS_MS` | Un evento (seña, cancelación) más viejo que esto ya no se avisa: llegaría tarde. | `3600000` |
| `PANEL_MAX_DUENO_HORA` | Mensajes al dueño por negocio y hora; al pasarse se saltean y quedan para el próximo barrido. | `30` |
| `PANEL_MAX_RECORDATORIOS_BARRIDO` / `PANEL_LOTE_AUTOCOMPLETAR` | Recordatorios por pasada / turnos por transacción del autocompletado (máx. 1000). | `200` / `200` |

**Jobs** (todos en `whatsapp`):

| Job | Cuándo | Qué hace |
|---|---|---|
| `enviar-codigo-verificacion-celular` | lo encola `apps/web` (`{ negocioId, pedidoId }`, `@turnia/core`) | `generarVerificacionCelular` (código de 6 dígitos con CSPRNG; **solo se guarda su HMAC**) → reclama `notificacion_enviada('verificacion', pedidoId)` → lo manda al celular cargado desde el WhatsApp del negocio (texto con la ventana abierta; si no, `WA_TEMPLATE_VERIFICACION`). Idempotente: `ya_generado`/`no_vigente` no mandan nada y un reintento **nunca genera otro código** (si el envío falló el dueño pide otro). Sin plantilla y con la ventana cerrada no genera nada (`sin_plantilla`). El código no se guarda, no se loguea y no viaja por Redis; el `failedReason` es solo el código corto (`secreto_faltante`, `error_base`…). |
| `barrido-recordatorios` | cada 5 min | Ver «Recordatorio». |
| `responder-recordatorio` | lo encola el webhook al tocar un botón | Ver «Botones». |
| `barrido-alertas` | cada 30 s | Seña recibida y turno cancelado de la última hora (ver «Alertas al dueño»). |
| `alerta-algo-anda-mal` | lo encolan los puntos que detectan el problema | Ver «Alertas al dueño». |
| `barrido-resumenes` | cada 5 min | Resumen diario y semanal a la hora local de cada negocio. |
| `autocompletar-turnos` | cada 5 min | S9: `autocompletarVencidos` en lotes (`FOR UPDATE SKIP LOCKED`): `reservado` con `fin + 48 h` cumplido → `completado`. Lo que el negocio marcó («¿Vino?») o canceló no se toca. |

**Recordatorio (S4, S8).** `barrido-recordatorios` mira los `reservado` con cliente que empiezan en las próximas ~50 h y por cada uno corre `debeEnviarRecordatorio` (`@turnia/core`) con la zona del negocio y su `recordatorio_hora` (10:00 por defecto; seguro con horario de verano): a la hora, **atrasado solo con ≥ 3 h de anticipación**, nunca si el turno se reservó **después** del momento (el cliente acaba de recibir la confirmación) ni uno empezado. Por cada uno: candado de la conversación (si lo tiene otro job, espera al próximo barrido) → relee el turno → **`reclamarNotificacion('recordatorio', turnoId)` ANTES de enviar** (varios workers a la vez: manda uno solo) → plantilla con los botones, guardada como mensaje `sistema` (clave `recordatorio-<turnoId>`, que es una segunda barrera de idempotencia). Siempre plantilla (los botones solo existen en ella), también con la ventana abierta. **A lo sumo una vez**: un fallo de WhatsApp deja el mensaje `fallido` y no se reintenta (podría duplicar uno que sí llegó). Un cliente cargado a mano sin conversación recibe igual (se crea la conversación). Si el cliente no contesta, no pasa nada: el turno sigue.

**Botones (S8).** Meta entrega el toque como `type: "button"` (botón de plantilla) o `type: "interactive"`/`button_reply`. `@turnia/whatsapp` todavía no los parsea (los devuelve como «otros»), así que el worker los lee del cuerpo ya verificado (`src/whatsapp/botones.ts`). El payload es `rec:c:<turnoId>` (Confirmo) o `rec:x:<turnoId>` (Cancelar) y **no es una credencial**: el cliente sale siempre de la conversación de donde llegó el toque. El toque queda en la conversación como texto («Confirmo»), marcado atendido (**no pasa por el modelo**), y se encola `responder-recordatorio` (`jobId = recordatorio-resp-<mensaje>`, idempotente por el mensaje):
- **Confirmo** → `registrarConfirmacionRecordatorio` (exige que el turno sea de ese cliente, `reservado` y no empezado) → «¡Gracias por confirmar! Te esperamos lunes 15:00.».
- **Cancelar** → el mismo guard que el bot (`listarTurnosDeCliente` del `cliente_id` de la conversación) y `cancelarTurno` como el usuario Bot con `quienCancela: "cliente"` (**regla de seña**: reembolso solo dentro del plazo): «Listo, cancelé tu turno de Corte (lunes 15:00). Te devolvemos la seña de $3.000.» / «…Como faltaban menos de 24 horas para el turno, la seña de $3.000 no se devuelve.» / sin seña, solo la cancelación.
- Un turno de otro cliente, de otro negocio, inexistente o empezado responde lo mismo: «No encontré ese turno…» (no se revela de quién es); uno ya cancelado, «Tu turno ya estaba cancelado.».
La migración 0020 amplía las claves del autor `sistema` de la base a `recordatorio-<uuid>` y `recordatorio-resp-<uuid>` (salen aunque una persona tenga la conversación, con la ventana de 24 h y el cliente borrado igual que antes).

**Alertas al dueño (S3, S6, S7).** Cada alerta sale **solo si está encendida Y el celular está verificado** (lo filtran las consultas de la base y se vuelve a comprobar), **una sola vez** (`notificacion_enviada` reclamada antes de enviar) y desde el número de **ese** negocio (`wa_cuenta`) al celular de **ese** dueño. Con la ventana de 24 h del dueño abierta (si él le escribió al número del negocio, existe un cliente con su teléfono) va texto libre; si no, la plantilla `WA_TEMPLATE_ALERTA_*` (sin ella no se manda ni se reclama). Un fallo de WhatsApp después de reclamar **no se reintenta** (se loguea el código). Tope por negocio y hora (`PANEL_MAX_DUENO_HORA`).
- **Seña recibida** (clave = id del pago) y **turno cancelado** (clave = id del turno): `barrido-alertas` lee la base, así que ve **cualquier origen** (panel, bot, botón «Cancelar», reprogramación excluida) sin que quien lo hizo avise. Quién canceló y desde qué estado lo guarda `cancelarTurno`/`reprogramarTurno` (migración 0020: `turno.cancelado_por`, `cancelado_estado_previo`); no avisan una reprogramación, un `pendiente_sena` ni un vencimiento por falta de pago. El texto dice quién canceló y **qué pasó con la seña** (sin seña / se queda en el negocio / se está devolviendo / ya se devolvió / no se pudo devolver). Solo se avisa lo ocurrido en la última hora.
- **Algo anda mal** (clave `<motivo>:<día local>`, o `<motivo>:<referencia>`): `whatsapp_desconectado` (un envío sin cuenta, con el token ilegible o rechazado por Meta), `mp_desconectado` (el negocio no tiene cuenta de Mercado Pago al cobrar o devolver), `mp_token` (no se pudo renovar el token de MP), `reembolso_agotado` (5 intentos fallidos; **una vez por pago**). Los motivos con día se avisan **una vez por día local mientras dure**. **Limitación inherente:** si WhatsApp está desconectado, el aviso por WhatsApp tampoco puede salir (se intenta y se loguea `panel.dueno_fallido`/`panel.sin_cuenta`); el panel es el canal para ese caso.
- **Resumen diario** (clave = fecha local): desde la hora local configurada (`resumen_diario_hora`, 08:00 por defecto) hasta 3 h después (si el worker estuvo caído; nunca un «a primera hora» a la tarde), con los turnos `reservado` del día (hora, cliente, servicio, profesional, ✅ si confirmó) y las señas pendientes. Un día sin turnos no manda nada.
- **Resumen semanal** (clave = fecha local del día): el día de la semana y la hora configurados (apagado por defecto). Los números salen del código (`metricasSemanales` de `@turnia/core` sobre `leerDatosMetricas`: los 7 días anteriores a hoy vs. los 7 de antes) y `resumenSemanal` de `@turnia/ai` redacta y recomienda **solo con esas cifras**; cualquier cifra inventada, un link o un texto largo lo reemplaza por la **plantilla armada por código**. Sin clave de DeepSeek (modelo falso), con el modelo caído o vencido el plazo, sale la plantilla.

**Dónde quedan los mensajes al dueño.** No son una conversación de cliente: no se guardan como `mensaje` y no aparecen en ninguna bandeja (aunque el dueño sea además un cliente con ese número). La constancia de cada envío es su fila en `notificacion_enviada` (tipo, clave, instante; el worker solo inserta). Los logs llevan solo tipo, id del negocio y códigos cortos: nunca el texto, el celular ni el código.

**Qué no está probado en vivo**: nada de lo que habla con Meta (plantillas con botones, ventana de 24 h con el dueño); los tests usan el proveedor simulado, que registra los componentes enviados.

**Contratos para `apps/web` (T5).** El job `enviar-codigo-verificacion-celular` y su payload viven en `@turnia/core` (`encolarVerificacionCelular`); `recordatorio_hora`, el resumen diario y semanal y los interruptores se leen de `alertas_negocio` en cada barrido (guardarlos desde la web alcanza, sin tocar el worker). El panel puede mostrar `confirmacion_turno` y `notificacion_enviada` (solo lectura).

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
