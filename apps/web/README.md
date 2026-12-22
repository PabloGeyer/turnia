# @turnia/web

Next.js (App Router): panel del comerciante y autenticación (Better Auth) sobre `usuario`
(ver `packages/db/README.md`, sección "Autenticación"). Las páginas del panel
viven en una rama posterior (`feat/auth-3-ui`).

## Desarrollo local

```sh
docker compose up -d --wait
pnpm --filter @turnia/web dev
```

No se usan archivos `.env*` (bloqueados por el harness); configurar las
variables en el entorno de ejecución.

## Variables de entorno

| Variable | Obligatoria en producción | Descripción |
|---|---|---|
| `BETTER_AUTH_SECRET` | Sí | Secreto de Better Auth (firma de sesiones/tokens). En desarrollo/test se usa un valor fijo marcado como no-secreto si falta. Generar con `openssl rand -base64 32`. |
| `BETTER_AUTH_URL` | No | URL pública de la app (default `http://localhost:3000`). |
| `BETTER_AUTH_TRUSTED_ORIGINS` | No | Lista separada por comas de orígenes confiables adicionales. |
| `AUTH_DATABASE_URL` | Sí | Conexión de Postgres del servidor de auth, con el rol `turnia_auth` (ver `packages/db/README.md`). En desarrollo/test cae a `DATABASE_URL` (el superusuario local) si falta. |
| `RESEND_API_KEY` + `EMAIL_FROM` | Sí (las dos) | Credenciales de Resend para enviar emails reales. Si faltan en desarrollo/test, los emails se loguean por consola en vez de enviarse. |
| `AUTH_CLIENT_IP_HEADER` | Sí | Header que el proxy inverso sobreescribe con la IP real del cliente (ver "Rate limiting" abajo). En desarrollo/test, si falta, el rate limit usa una clave fija en vez de confiar en `X-Forwarded-For`. |
| `ASISTENTE_RATE_LIMIT_POR_MINUTO` / `REDIS_URL` | No | Turnos por minuto y usuario del asistente (default 10) y Redis opcional para compartir el contador (ver "Asistente"). |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | No | Credenciales de Google OAuth (T6b). Si falta cualquiera de las dos, el login con Google queda deshabilitado y el botón no se muestra. |

`DATABASE_URL` (ver `packages/db/README.md`) es la conexión de la aplicación
(`src/server/db.ts`): en producción tiene que apuntar al rol de login con
`turnia_app`, nunca al superusuario ni al rol de auth.

## Negocios y negocio activo (T7)

- `/panel`: si el usuario no tiene negocios, muestra el formulario para crear
  el primero. Si tiene, muestra el negocio activo y, con más de uno, un
  selector para cambiarlo.
- `/panel/negocios/nuevo`: crear otro negocio. Quien lo crea queda como dueño
  y pasa a ser el negocio activo.

El negocio activo se guarda en la cookie `turnia_negocio` (`httpOnly`,
`SameSite=Lax`, `Secure` en producción). Es solo una preferencia, no un
permiso: en cada request se leen los negocios del usuario (con RLS) y la
cookie se respeta únicamente si nombra uno de ellos; si no, se usa el primero.
La acción de cambiar de negocio ignora cualquier id al que el usuario no
pertenezca. Los errores de creación viajan en la URL como código
(`?error=nombre|rubro|general`) y la página solo muestra mensajes conocidos:
un texto arbitrario en `?error=` se ignora.

## Asistente (Fase 3 · T4)

`/panel/asistente` (enlazado desde `/panel`): chat para configurar el negocio activo charlando. La
conversación vive solo en el navegador (no se persiste); se limita a 60 mensajes de 4000 caracteres
en el cliente (`src/lib/asistente/limites.ts`) y otra vez en el servidor.

- **Streaming.** El chat (`chat.tsx`, client component) hace `POST /api/asistente` (Route Handler) y lee
  un stream NDJSON (`texto` / `fin` / `error`, ver `src/lib/asistente/eventos.ts`). El handler exige
  sesión verificada y negocio activo (la cookie solo vale si el usuario pertenece a ese negocio),
  comprueba el origen (CSRF; los Route Handlers no tienen la protección de las
  server actions), carga la config con `leerConfig` y llama a `asistenteConfig` con
  `crearProveedoresDesdeEnv()`. Los errores del proveedor nunca llegan al cliente: solo un mensaje
  genérico (y se loguea únicamente el tipo de error). Las claves nunca salen del servidor.
- **Modo de prueba.** Sin `DEEPSEEK_API_KEY` el modelo es el falso y la página muestra "Modo de
  prueba: el asistente usa respuestas simuladas". No se disfraza de real.
- **Propuesta.** Cuando el asistente devuelve una propuesta validada se muestra el `diffConfig`
  agrupado (se agrega / se modifica / se elimina, con antes → después) y la versión sobre la que se
  armó, con "Aplicar cambios" y "Descartar". Un mensaje nuevo descarta la propuesta anterior. El texto
  del asistente y los valores del diff se renderizan como texto plano (sin `dangerouslySetInnerHTML`).
- **Aplicar** (`aplicarCambiosAction`, server action): el negocio y el rol salen de la sesión del
  servidor (nunca un `negocioId` del cliente). `aplicarPropuesta` (`src/server/asistente/aplicar.ts`)
  limita el tamaño de la propuesta (200 000 caracteres de JSON), la **re-valida con
  `ConfigNegocioSchema`**, rechaza al staff sin tocar la base (el botón ni se muestra) y llama a
  `aplicarConfig` con `versionEsperada`; la base vuelve a exigir ser dueño. Los `ConfigError` se
  traducen a español (`src/lib/asistente/errores.ts`): `version_desactualizada` ("La configuración
  cambió mientras charlabas; pedile al asistente que vuelva a proponer"), `propuesta_invalida` (lista
  los mensajes), `solo_owner`, `sin_acceso` y un genérico para `error_base`/desconocidos. Tras aplicar
  se muestran los cambios y los servicios/profesionales que quedaron inactivos por tener turnos.
- **Seguridad del endpoint** (`src/server/asistente/manejador.ts`), en este orden y antes de leer el
  cuerpo, la base o llamar al modelo: (1) `Origin` completo (esquema + host + puerto) contra
  `BETTER_AUTH_URL` y `BETTER_AUTH_TRUSTED_ORIGINS` (coincidencia exacta, como Better Auth; nunca se mira
  `Host` ni `X-Forwarded-Host`) → 403; (2) sesión verificada y negocio activo → 401; (3) cupo por usuario
  → 429 con `Retry-After`. Después, el cuerpo se lee con tope de bytes por streaming (413; se cancela al
  pasar el límite) y la conversación se valida (400) antes de `leerConfig`.
- **Rate limit.** `ASISTENTE_RATE_LIMIT_POR_MINUTO` (entero ≥ 1; por defecto 10) turnos por minuto y
  usuario, ventana fija. Con `REDIS_URL` el contador vive en Redis (compartido entre instancias); sin
  ella, en memoria del proceso: **con varias instancias cada una cuenta por separado** (tope efectivo =
  límite × instancias), así que en producción conviene configurar `REDIS_URL`. Si Redis falla, se usa el
  contador en memoria (nunca queda sin límite).
- **Mensajes de validación en español.** Los errores de `ConfigNegocioSchema` sin texto propio (tipos,
  claves desconocidas) usan el locale `es` de Zod; los mensajes propios del esquema se conservan.

Los límites del cliente se duplican a propósito (el cliente no puede importar `@turnia/ai` sin
arrastrar el SDK) y `turno.test.ts` verifica que coincidan con los del asistente.

### Audio (Fase 3 · T5)

El chat tiene un botón "🎤 Grabar audio" (`microfono.tsx`, `MediaRecorder`; webm/opus o el formato que
soporte el navegador, p. ej. mp4 en Safari). Muestra el estado "Grabando 0:07 / 2:00" con un botón
"■ Detener", corta solo a los 2 minutos y suelta el micrófono al terminar o al salir de la página. Si
el permiso se deniega, no hay micrófono o el navegador no soporta la grabación, muestra un mensaje en
español. La transcripción se **escribe en el cuadro de mensaje** para que el comerciante la revise y la
edite; nunca se envía sola.

`POST /api/asistente/audio` (`src/server/asistente/audio.ts`) pasa por la misma puerta que el chat
(origen → sesión y negocio activo → cupo por usuario, **el mismo contador** que los turnos), y después
exige un `Content-Type` de la lista (`audio/webm`, `ogg`, `mp4`, `mpeg`, `wav`, `x-wav`, `x-m4a`,
`flac`; otro → 415), lee el cuerpo con tope de 10 MB por streaming (413), llama al `ProveedorSTT` de
`crearProveedoresDesdeEnv()` (Groq Whisper con `GROQ_API_KEY`; si no, el falso) y devuelve `{ texto }`
(máx. 4000 caracteres). Errores del proveedor → 502 genérico en español; transcripción vacía → 422. El
audio y las transcripciones no se loguean ni se guardan (solo se registra el tipo de error del
proveedor). Sin `GROQ_API_KEY` el banner dice "Modo de prueba: la transcripción de audio es simulada"
(y se combina con el del modelo falso). `Permissions-Policy` permite el micrófono solo al propio sitio.

## Mercado Pago (Fase 4 · T4)

`/panel/pagos` (enlazado desde `/panel`): conectar y desconectar la cuenta de Mercado Pago del negocio activo y ver los
últimos 20 pagos de seña (pendiente de seña / seña pagada / reembolso pendiente / reembolsado; los miembros los leen).

- **Variables.** `MP_CLIENT_ID` + `MP_CLIENT_SECRET` (las dos, si no se usa el proveedor simulado), `MP_REDIRECT_URI`
  (opcional; por defecto `${BETTER_AUTH_URL}/api/pagos/mp/callback`, y es la URL que hay que registrar en la app de MP) y
  `PAGOS_TOKENS_KEY` (32 bytes en base64, `openssl rand -base64 32`). **En producción `PAGOS_TOKENS_KEY` es obligatoria**: sin
  ella conectar falla cerrado (`?mp=config`). Solo con `NODE_ENV !== "production"` se usa una clave fija de desarrollo (no
  secreta). Una clave presente pero mal formada falla en cualquier entorno.
- **Modo de prueba (S10).** Sin credenciales el proveedor es el simulado y la página lo dice ("Modo de prueba: Mercado Pago
  simulado"). "Conectar" vuelve directo al callback con un código de prueba (no hay pantalla de MP) y guarda tokens falsos.
- **Inicio** (`conectarMpAction`, server action: Next.js exige mismo origen). Solo el dueño. Genera `state` (32 bytes
  aleatorios) y PKCE S256; guarda state + verifier + usuario + negocio + vencimiento (10 min) en una cookie `turnia_mp_oauth`
  (`httpOnly`, `SameSite=Lax` —el callback es una navegación de primer nivel—, `Secure` en producción, `path` del callback),
  cifrada con AES-256-GCM (subclave derivada de `PAGOS_TOKENS_KEY`): en la URL solo viaja `state` y el `code_challenge`.
- **Callback** (`GET /api/pagos/mp/callback`, `src/server/pagos/callback.ts`), en orden: sesión verificada → clave →
  parámetros (Zod) → `state` (cookie, coincidencia exacta, no vencido, mismo usuario y negocio, un solo uso) → dueño del
  negocio activo → parámetro `error` de MP → intercambio del código con `code_verifier` → cifrado de access/refresh →
  upsert en `mp_cuenta` (`conectarCuenta` de `@turnia/db`, con `withTenant`; RLS exige dueño). Siempre redirige a
  `/panel/pagos?mp=<código>` (`conectado|desconectado|cancelado|estado|solo_owner|config|error`; cualquier otro valor se
  ignora) y borra la cookie. No se loguea ningún token, código ni state, y los tokens nunca llegan al cliente (ni cifrados:
  la página solo lee `mp_user_id` enmascarado, `conectado_at` y `expira_at`).
- **Un solo uso.** La cookie se borra en la respuesta y además el proceso recuerda los `state` consumidos. Ese registro es
  **por proceso**: con varias instancias, el segundo uso lo frena la cookie (que solo tiene el navegador que inició el flujo).
- **Desconectar** (`desconectarMpAction`): dueño solamente; **borra la fila** de `mp_cuenta` (los tokens dejan de existir en
  Turnia). No hay (en `@turnia/pagos`) una llamada para revocar el acceso en Mercado Pago: el mensaje le indica al dueño
  hacerlo desde su cuenta de MP.
- **Link de pago de la seña (Fase 4 · T6, S1, S5).** Quien reserva con seña usa `reservarConSenaYEncolar`
  (`src/server/pagos/reservar-con-sena.ts`): llama a `reservarConSena` y, si hay pago, encola `crear-link-sena` en la cola
  `pagos` (nombre, payload y opciones de `@turnia/core`; el productor con BullMQ vive solo en `src/server/pagos/encolar-link.ts`,
  que usa `REDIS_URL`). `reservarConSenaYEncolar` y `obtenerLinkSena` son los puntos de entrada documentados: **todavía no tienen un llamador de producción** (la UI de reservas llega con el bot en la Fase 5; acá no se construye una). La reserva nunca depende de Redis: si la cola falla o tarda más de 3 s se registra
  `pago.link_no_encolado` (solo el id del pago) y el turno sigue su vencimiento normal, y el job `encolar-links-pendientes` del worker lo vuelve a encolar en el siguiente minuto. El worker crea el link (la web no lee
  tokens). `/panel/pagos` muestra por cada seña pendiente el enlace "Link de pago", "Creando el link de pago…" o el motivo
  ("Mercado Pago no conectado"). `obtenerLinkSena` (de `@turnia/db`) devuelve `{ estado, link, linkError }` a cualquier miembro.
- **Staff.** `mp_cuenta` no tiene política para el staff (RLS): no lee tokens ni el id de la cuenta. Aun así `/panel/pagos` le
  muestra "Mercado Pago está conectado desde el …" o "no está conectado" con `estadoConexionMp` (función `SECURITY DEFINER`
  `mp_conexion_estado()` de `@turnia/db`, que devuelve solo `{ conectado, conectado_at }`), y los pagos.
- **Acceso a `mp_cuenta`.** Las lecturas y escrituras (`conectarCuenta`, `leerCuenta`, `desconectarCuenta`, `estadoConexionMp`,
  `listarUltimosPagos`) viven en `packages/db/src/mp-cuenta.ts`; `src/server/pagos/cuenta.ts` solo las reexporta: la web no usa
  `schema` ni arma consultas.

## Autenticación

Implementada con [Better Auth](https://www.better-auth.com) sobre la tabla
`usuario` existente:

- Email + contraseña (mínimo 10 caracteres, hash scrypt por defecto de Better Auth).
- Link mágico por email.
- Verificación de email obligatoria: sin sesión hasta verificar. Un intento de
  login con contraseña correcta mientras el email sigue sin verificar reenvía
  el email de verificación en silencio (`emailVerification.sendOnSignIn`).
- Recuperación de contraseña por email.
- Sesiones por cookies `httpOnly` (`Secure` en producción, `SameSite=Lax` por defecto de Better Auth).
- Cuentas de servicio: ningún flujo (login, registro, link mágico, recuperar/verificar, vincular OAuth) alcanza al usuario Bot de un negocio (`bot+<id>@turnia.invalid`; en realidad todo `@turnia.invalid`, ver `esEmailReservado` en `@turnia/db`). No sale correo, las respuestas son las mismas que para un email desconocido y `databaseHooks` impiden crear sesiones o cuentas para él.
- Google OAuth (T6b): deshabilitado hasta tener credenciales reales.
- Código por WhatsApp (T6c): fuera de alcance, Fase 5.

Páginas: `/registro`, `/ingresar`, `/verificar-email`, `/olvide-contrasena`,
`/restablecer-contrasena`, y `/panel` (protegida del lado del servidor:
redirige a `/ingresar` sin sesión verificada). Los formularios de login y
recuperación de contraseña dan siempre el mismo mensaje genérico, para no
revelar si un email está registrado.

### No enumeración de cuentas en el login

`POST /api/auth/sign-in/email` da siempre la misma respuesta (401,
`{code: "INVALID_EMAIL_OR_PASSWORD"}`) para un email desconocido, una
contraseña incorrecta y un email conocido pero sin verificar con la
contraseña correcta. Better Auth distingue estos dos últimos casos con
códigos y estados HTTP distintos (`401 INVALID_EMAIL_OR_PASSWORD` vs.
`403 EMAIL_NOT_VERIFIED`); como no hay forma soportada de cambiar el estado
HTTP de un error ya lanzado desde `hooks.after` (cambia el cuerpo, no el
estado, que el dispatcher de Better Auth ya capturó antes de correr el hook),
`src/app/api/auth/[...all]/route.ts` envuelve la respuesta del handler y
reescribe únicamente ese caso, por el campo estructurado `code` (nunca por
coincidencia de texto del mensaje). Ver
`src/server/auth/mask-sign-in-errors.ts`.

### Rate limiting

Las rutas de Better Auth corren en Next.js Route Handlers, que no exponen la
IP del socket; el rate limiter solo puede leerla de un header. Por defecto,
Better Auth confía en `X-Forwarded-For` con un único valor, que cualquier
cliente puede setear directamente para elegir su propio balde de rate limit
(verificado: 10 intentos fallidos con valores de XFF distintos nunca daban
429). `advanced.ipAddress.ipAddressHeaders` queda configurado para confiar
**únicamente** en el header de `AUTH_CLIENT_IP_HEADER` (nunca en
`X-Forwarded-For`):

- **En producción, es obligatorio.** El proxy inverso (Traefik/Coolify) tiene
  que sobreescribir ese header con la IP real antes de reenviar la petición a
  Next.js; si el cliente puede setearlo libremente, vuelve a ser spoofeable.
  Con Traefik (como usa Coolify), un middleware de `headers` que fuerza
  `X-Real-Ip` (o el header elegido) al valor que ve el proxy cumple esto; no
  alcanza con reenviar el `X-Forwarded-For` del cliente tal cual.
- **Fuera de producción**, si falta la variable, no se confía en
  `X-Forwarded-For`: el rate limiter cae a una clave fija (determinística,
  para tests) en vez de a un header que el cliente controla.

Almacenamiento en memoria (una sola instancia de Next.js hoy, así que no hace
falta coordinar estado entre procesos; revisar `storage: "database"` cuando
haya más de una instancia). Better Auth además aplica un límite especial fijo
(3 intentos cada 10 segundos) a `/sign-in*` y `/sign-up*` que no se puede
subir vía la opción `rateLimit.max` de nivel superior; solo lo reemplazan
`rateLimit.customRules` por ruta, que hoy no se usan. No hay, en esta versión
de Better Auth, una forma económica de limitar por email además de por IP
(la clave del limiter es siempre `ip|ruta`, no el cuerpo de la petición); si
hiciera falta esa capa extra, habría que agregar un contador aparte (Redis o
una tabla) por fuera del rate limiter de Better Auth.

## Tests

Tests de integración (Vitest) contra un Postgres real, con el mismo patrón de
base temporal que `packages/db` (ver ahí). Requieren Postgres levantado:

```sh
docker compose up -d --wait
pnpm --filter @turnia/web test
```
