# @turnia/whatsapp

Cliente de la **WhatsApp Cloud API** (Graph API de Meta) con `fetch` plano (sin SDK) y proveedor simulado. Toda respuesta y todo webhook se validan con Zod. No depende de la base de datos. La verificación de `X-Hub-Signature-256` vive en `@turnia/core` (no se duplica acá).

## Interfaz `ProveedorWhatsApp`

| Método | Endpoint (Graph `/{version}`) | Devuelve |
|---|---|---|
| `enviarTexto({ accessToken, phoneNumberId, para, texto, responderA? })` | `POST /{phone-number-id}/messages` (`type: text`) | `{ waMessageId }` |
| `enviarPlantilla({ ..., para, nombre, idioma = "es_AR", componentes? })` | `POST /{phone-number-id}/messages` (`type: template`) | `{ waMessageId }` |
| `marcarLeido({ accessToken, phoneNumberId, waMessageId })` | `POST /{phone-number-id}/messages` (`status: read`) | — |
| `descargarMedia({ accessToken, mediaId, maxBytes })` | `GET /{media-id}` → `GET <url>` (ambos con Bearer) | `{ bytes, mime }` |
| `intercambiarCodigo({ code })` | `POST /oauth/access_token` (form: `client_id`, `client_secret`, `code`) | `{ accessToken, expiraEn \| null }` |
| `obtenerNumeros({ accessToken, wabaId })` | `GET /{waba-id}/phone_numbers` | `NumeroWaba[]` |
| `suscribirApp({ accessToken, wabaId })` | `POST /{waba-id}/subscribed_apps` | — |
| `registrarNumero({ accessToken, phoneNumberId, pin })` | `POST /{phone-number-id}/register` | — |

`para` es E.164 **sin `+`** (solo dígitos, 8–15). Los ids que van en la ruta se validan antes de llamar (sin path traversal). `descargarMedia` rechaza por `file_size`, por `Content-Length` y cuenta bytes mientras lee el stream (lo corta apenas supera `maxBytes`). El Bearer token solo se manda a la `url` de descarga si es `https` (sin credenciales ni puerto distinto de 443) y su host es `lookaside.fbsbx.com`, `*.fbcdn.net` o `*.whatsapp.net`; si no, `respuesta_invalida` sin tocar la red. `file_size` puede venir como número o como string numérico. En el webhook, un `entry` mal formado se saltea sin perder los demás.

### Embedded Signup: pasos
1. El front obtiene `code` (y `waba_id`/`phone_number_id` por el evento del SDK de Meta).
2. `intercambiarCodigo` → business token (**obligatorio**).
3. `suscribirApp` (**obligatorio** para recibir webhooks de ese WABA).
4. `obtenerNumeros` (para elegir/mostrar el número).
5. `registrarNumero` (`/register` con PIN de 6 dígitos): **no confirmado** si es obligatorio en Embedded Signup; para números de la Cloud API creados por el flujo suele hacerse al registrar el número. Se expone, el orquestador decide.

## Webhook

`parsearWebhook(body)` → `EventoWhatsApp[]`:
- `mensaje`: `{ de, waMessageId, timestamp: Date, tipoMensaje: texto|audio|otros, texto?, mediaId?, mime?, nombrePerfil?, phoneNumberId }`.
- `estado`: `{ waMessageId, estado: enviado|entregado|leido|fallido, timestamp?, phoneNumberId, error?: { codigo, titulo } }`.
Un sobre que no es de WhatsApp lanza `respuesta_invalida`; cambios que no son `messages`, mensajes/estados mal formados o estados desconocidos se ignoran sin romper el lote; tipos que no son texto/audio salen como `otros`.

## Errores

`ErrorWhatsApp` con `codigo` (y `status`, `codigoMeta`): `token_invalido` (190, 102, 200–299, HTTP 401/403), `fuera_de_ventana` (**131047**), `plantilla_invalida` (132000–132999), `rate_limit` (4, 17, 32, 613, 80007, 130429, 131056, HTTP 429), `numero_invalido` (131026, 131021, 131009, 100 con HTTP 400, o destino mal formado), `red` (5xx, red, timeout 10 s; 30 s para media), `respuesta_invalida` (forma inesperada y otros 4xx), `media_demasiado_grande`.
Los mensajes son texto fijo: nunca incluyen tokens, app secret, PIN, números ni cuerpos de respuesta.

## Variables de entorno

| Variable | Uso |
|---|---|
| `WA_APP_ID` | App ID de Meta |
| `WA_APP_SECRET` | App secret (solo servidor) |
| `WA_GRAPH_VERSION` | Versión de la Graph API (`vNN.N`); por defecto `v23.0`. Formato inválido → default + advertencia |

`crearProveedorWhatsAppDesdeEnv(env = process.env, { fetch? })` → `{ proveedor, modo, advertencias }`. Real solo con **ambas** `WA_APP_ID` y `WA_APP_SECRET`; si no, el falso con `modo: "falso"` y advertencia. Nunca simula ser real.

Versiones: https://developers.facebook.com/docs/graph-api/changelog (la lista pública no pudo confirmarse como "última"; `v23.0` es un valor conservador y configurable).

## Modo falso

`crearProveedorWhatsAppFalso()`: en memoria, sin red. `outbox` (texto/plantilla/leído, en orden), `encolarEntrante` / `tomarEntrantes` / `entrantes`, `registrarMedia(id, bytes, mime)`, `definirNumeros`, `fallarCon(codigo | null, soloEn?)`. Código `"invalido"` en `intercambiarCodigo` falla. `cuerpoWebhookDe(evento)` arma un body estilo Meta (round-trip con `parsearWebhook`).

## Qué no está probado en vivo

Los tests mockean `fetch`; no hubo contacto con Meta (sin Business ni número, S10). Sin confirmar contra la API real:
- `intercambiarCodigo` por **POST form** (la doc muestra GET con query; POST se eligió para no poner el secret en la URL) y que el token de Embedded Signup no necesite `redirect_uri`.
- Si `registrarNumero` es obligatorio en Embedded Signup.
- El mapeo exacto de códigos de error (tomado de la tabla pública de error codes) y `error_subcode`s.
- `file_size` en `GET /{media-id}` (se trata como opcional) y el formato de `phone_numbers` (`fields`).
- Que `/subscribed_apps` sin `override_callback_uri` alcance (usa el webhook configurado en la app).
