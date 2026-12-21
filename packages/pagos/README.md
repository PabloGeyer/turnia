# @turnia/pagos

Cobro de señas con **Mercado Pago**: el comerciante conecta su cuenta por OAuth y cobra directo en ella (Turnia no cobra comisión: no se envía `marketplace_fee`).
Cliente HTTP propio con `fetch` (sin SDK de MP); toda respuesta se valida con Zod. No depende de la base de datos.

## Interfaz `ProveedorPagos`

| Método | Endpoint MP | Devuelve |
|---|---|---|
| `urlAutorizacion({ clientId, redirectUri, state, codeChallenge? })` | `https://auth.mercadopago.com/authorization` | URL (con `state` anti-CSRF; PKCE S256 opcional) |
| `intercambiarCodigo({ code, redirectUri, codeVerifier? })` | `POST /oauth/token` (`authorization_code`) | `{ accessToken, refreshToken, expiraEn, mpUserId, scope }` |
| `refrescarToken({ refreshToken })` | `POST /oauth/token` (`refresh_token`) | ídem |
| `crearLinkDePago({...})` | `POST /checkout/preferences` (Checkout Pro) | `{ preferenciaId, url }` (`init_point`) |
| `consultarPago({ accessToken, paymentId })` | `GET /v1/payments/{id}` | `{ id, estado, monto, externalReference, fechaAprobacion }` |
| `reembolsar({ accessToken, paymentId, idempotencyKey })` | `POST /v1/payments/{id}/refunds` (total) | `{ reembolsoId, estado }` |

Estados: `pendiente | aprobado | rechazado | cancelado | reembolsado | contracargo` (desde `pending/in_process/in_mediation/authorized`, `approved`, `rejected`, `cancelled`, `refunded`, `charged_back`). Un estado desconocido es `respuesta_invalida`.
`crearLinkDePago` y `reembolsar` mandan `X-Idempotency-Key`; el vencimiento va en `expires: true` + `expiration_date_to = venceAt`.

## Errores

`ErrorPagos` con `codigo`: `token_invalido` (401/403), `no_encontrado` (404), `rate_limit` (429), `rechazado` (otros 4xx), `red` (5xx, red, timeout de 10 s), `respuesta_invalida` (JSON/forma inesperada).
Los mensajes son texto fijo: nunca incluyen tokens, el client secret ni cuerpos de respuesta.

## Variables de entorno

| Variable | Uso |
|---|---|
| `MP_CLIENT_ID` | Client ID de la app de MP |
| `MP_CLIENT_SECRET` | Client secret (solo servidor) |

`crearProveedorPagosDesdeEnv(env = process.env)` → `{ proveedor, modo, advertencias }`. Real solo si están **ambas**; si no, el falso con `modo: "falso"` y una advertencia explícita. Nunca simula ser real.

## Modo falso

`crearProveedorPagosFalso()`: en memoria, sin red. `simularPago(preferenciaId, { estado?, paymentId?, fechaAprobacion? })` (aprobado, rechazado, o tardío con una fecha posterior a `venceAt`), `fallarReembolsos(true)`, y `links` / `reembolsos` para inspeccionar. Código `"invalido"` en `intercambiarCodigo` falla. Los links y reembolsos son idempotentes por clave.

## Qué no está probado en vivo

Los tests mockean `fetch`; no hubo contacto con Mercado Pago (no hay app de desarrollador todavía, S10). Sin confirmar contra la API real: soporte de PKCE (`code_challenge`/`code_verifier`) en el flujo de OAuth, formato exacto de `expiration_date_to`, y los valores de `status` de reembolsos.
