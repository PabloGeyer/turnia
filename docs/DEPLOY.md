# Despliegue en un VPS con Coolify

Manual paso a paso para poner Turnia en producción: un VPS (Hetzner) con [Coolify](https://coolify.io), Postgres y Redis como recursos administrados por Coolify (con backups) y la aplicación (`web` + `worker` + un job de migraciones) desplegada desde `docker-compose.prod.yml`.

> Los nombres de menús y botones de Coolify cambian entre versiones: si algo no coincide, buscá el equivalente en [la documentación de Coolify](https://coolify.io/docs). Todo lo que depende del repo (variables, roles, URLs de webhooks) sí está verificado contra el código.

## Qué se despliega

| Pieza | Qué es | Puerto | Healthcheck |
|---|---|---|---|
| `web` | Next.js (`apps/web`, imagen `apps/web/Dockerfile`) | 3000 | `GET /api/salud` → `{"status":"ok"}` |
| `worker` | Jobs BullMQ + webhooks de Meta y Mercado Pago (`apps/worker`) | 3001 | `GET /health` → `{"status":"ok","redis":"ok"}` |
| `migrate` | Job de una sola vez (misma imagen que el worker): corre las migraciones de Drizzle con el login **migrador** y termina | — | — |
| Postgres 17 | Recurso de Coolify (fuera del compose) | 5432 | — |
| Redis 7 | Recurso de Coolify (fuera del compose) | 6379 | — |

`web` y `worker` esperan a que `migrate` termine bien (`depends_on: condition: service_completed_successfully`). Si una migración falla no arranca ninguno de los dos y el error queda en los logs de `migrate`. `migrate` queda en estado «Exited (0)» después de cada deploy: es lo esperado.

Además, al arrancar en producción, **`web` y `worker` validan su entorno**: si falta o está mal alguna variable obligatoria, el proceso termina con **un solo mensaje** que lista los nombres (nunca los valores), y si algún login de base de datos es superusuario o `BYPASSRLS`, se niega a arrancar (ver «Roles de Postgres»).

## 1. El servidor

1. Creá un VPS en Hetzner: **Ubuntu 24.04 LTS**, mínimo 2 vCPU y 4 GB de RAM (Coolify + Postgres + Redis + web + worker), con tu clave SSH. Desactivá el login por contraseña.
2. Firewall (el de Hetzner y/o `ufw`): abrí **22** (SSH, idealmente solo tu IP), **80** y **443**. El puerto **8000** (panel de Coolify) solo hasta que le pongas dominio y HTTPS al panel; después cerralo.
3. Instalá Coolify con el instalador oficial (leé el script antes de ejecutarlo): `curl -fsSL https://cdn.coollabs.io/coolify/install.sh | sudo bash`.
4. Entrá al panel, creá el usuario administrador (contraseña larga + 2FA) y, en *Settings*, poné un dominio con HTTPS al propio Coolify.
5. Activá actualizaciones de seguridad automáticas del sistema operativo (`unattended-upgrades`).

## 2. DNS

Creá dos registros `A` hacia la IP del VPS (reemplazá `example.com`):

| Registro | Para | Ejemplo |
|---|---|---|
| web | La aplicación | `app.example.com` |
| worker | Webhooks de Meta y Mercado Pago | `hooks.example.com` |

Coolify emite los certificados de Let's Encrypt solos cuando asignás el dominio (paso 7).

## 3. Postgres y Redis en Coolify

**Postgres.** *Project → New → Database → PostgreSQL* (versión **17**: es la que usan los tests y el CI; el mínimo es 15). Dejalo en la red de Coolify (sin publicar el puerto a internet). Anotá el usuario administrador, su contraseña y el host interno (`<uuid>`, aparece en *Postgres URL (internal)*). Después:

- **Backups:** en el recurso, *Backups* → programación diaria (`0 3 * * *`) con retención, y un destino S3 externo (Hetzner Object Storage, Backblaze, etc.). Un backup en el mismo disco no es un backup. **Probá una restauración** en una base descartable antes de tener datos reales.
- Creá la base de la aplicación: `CREATE DATABASE turnia;` (desde el terminal del recurso: `psql -U <admin> -d postgres -c 'CREATE DATABASE turnia'`). El script del paso 4 la deja a nombre del migrador.

**Redis.** *New → Database → Redis* (7). En su configuración:

- Persistencia activada (AOF) para que los jobs encolados sobrevivan a un reinicio.
- `maxmemory-policy noeviction`: BullMQ **lo exige** (con otra política Redis puede borrar claves de las colas).
- Puerto sin publicar. Anotá la *Redis URL (internal)*.

## 4. Roles de Postgres (una vez, y antes de la primera migración)

Turnia usa **cinco logins** distintos, cada uno con el mínimo privilegio. `packages/db/scripts/bootstrap-roles.sql` los crea (idempotente: se puede volver a correr, por ejemplo para rotar passwords).

| Login (por defecto) | Variable | Pertenece a | Para qué |
|---|---|---|---|
| `turnia_migrator` | `MIGRATOR_DATABASE_URL` | dueño de la base | Solo el job `migrate`: es dueño de tablas, tipos enum y funciones y puede crear `btree_gist`. No es superusuario. Lleva `BYPASSRLS` **porque la migración `0009` siembra los feriados en una tabla con RLS forzada**; nunca se usa en runtime |
| `turnia_app_login` | `DATABASE_URL` | `turnia_app` | `web` |
| `turnia_auth_login` | `AUTH_DATABASE_URL` | `turnia_auth` | `web` (Better Auth: sesiones y cuentas) |
| `turnia_worker_login` | `WORKER_DATABASE_URL` | `turnia_worker` | `worker` (pagos, webhooks, barridos) |
| `turnia_bot_login` | `BOT_DATABASE_URL` | `turnia_app` | `worker` (el bot reserva bajo RLS como el usuario Bot del negocio) |

Además el script: crea los roles de grupo `turnia_app` / `turnia_auth` / `turnia_worker` (`NOLOGIN`), deja a los cuatro logins de runtime **sin `SUPERUSER` y sin `BYPASSRLS`** (y sin `CREATEROLE`/`CREATEDB`), hace `REVOKE TEMPORARY ON DATABASE <base> FROM PUBLIC` (nadie crea tablas temporales salvo el dueño), `REVOKE CREATE ON SCHEMA public FROM PUBLIC` y verifica el resultado: si algo no quedó bien, falla.

Requisitos: psql ≥ 15 (usa `\getenv`; el del contenedor de Postgres 17 sirve) y correrlo con un rol administrador que pueda crear roles con `BYPASSRLS` (el superusuario del recurso de Coolify).

1. Generá cinco passwords distintos (hex: sin caracteres que escapar en las URLs):

   ```sh
   for r in MIGRATOR APP AUTH WORKER BOT; do echo "TURNIA_${r}_PASSWORD=$(openssl rand -hex 24)"; done
   ```

   Guardalos en tu gestor de contraseñas: los vas a necesitar para armar las URLs del paso 5.

2. Copiá el script al VPS y ejecutalo contra la base `turnia` dentro del contenedor de Postgres (`<contenedor>` = nombre del contenedor del recurso, `docker ps`). Los passwords viajan por variables de entorno, no por la línea de comandos ni en el archivo:

   ```sh
   export TURNIA_MIGRATOR_PASSWORD=... TURNIA_APP_PASSWORD=... TURNIA_AUTH_PASSWORD=... \
          TURNIA_WORKER_PASSWORD=... TURNIA_BOT_PASSWORD=...
   docker exec -i \
     -e TURNIA_MIGRATOR_PASSWORD -e TURNIA_APP_PASSWORD -e TURNIA_AUTH_PASSWORD \
     -e TURNIA_WORKER_PASSWORD -e TURNIA_BOT_PASSWORD \
     <contenedor> psql -U <admin> -d turnia -v ON_ERROR_STOP=1 -f - < packages/db/scripts/bootstrap-roles.sql
   ```

   Termina con `bootstrap-roles: OK ...`. Si falta algún password dice cuál y no toca nada. Para usar otros nombres de login: `-v app_login=...` etc. (ver el encabezado del script).
3. Limpiá el historial del shell (`history -c`) y no pegues los passwords en tickets o chats.

> **Cuidado con los logs de Postgres:** si el servidor tiene `log_statement = 'all'` o `'ddl'`, el `ALTER ROLE ... PASSWORD` queda en el log. En el recurso de Coolify el valor por defecto es `none`.

## 5. La aplicación en Coolify

1. *Project → New → Resource → Docker Compose* (con GitHub App o repo público). Repo de Turnia, rama `main`, **Base Directory** `/` y **Docker Compose Location** `/docker-compose.prod.yml`.
2. Activá *Connect to Predefined Network* para que `web`, `worker` y `migrate` alcancen por nombre interno a Postgres y Redis (los hosts `<uuid>` de las URLs internas).
3. Cargá las variables de entorno (sección siguiente). El compose declara las obligatorias con `${VAR:?}`: si falta una, el deploy falla indicando su nombre. Ninguna es una variable de *build*: marcalas todas como *runtime only*.
4. Cada servicio solo recibe las variables que usa: el login migrador existe únicamente en `migrate`.

### Variables de entorno

Leyenda: **Oblig.** = obligatoria en producción (`NODE_ENV=production`): si falta, el servicio no arranca y lista el nombre. **Opc.** = opcional; sin ella el módulo queda simulado o sin configurar. Los secretos nunca van al repo ni a la imagen: solo a Coolify.

Placeholders: `<pg>` = host interno de Postgres, `<redis>` = host interno de Redis, `<dom-web>` / `<dom-worker>` = los dominios del paso 2.

#### Compartidas (web y worker)

| Variable | Servicio | Oblig. | Cómo se obtiene |
|---|---|---|---|
| `REDIS_URL` | web, worker | Oblig. | `redis://:<password>@<redis>:6379` (la URL interna del recurso). Con ella el rate limit del asistente se comparte entre instancias y el web encola jobs |
| `PAGOS_TOKENS_KEY` | web, worker | Oblig. | `openssl rand -base64 32`. **El mismo valor en web y worker.** Cifra los tokens de Mercado Pago (AES-256-GCM) |
| `WHATSAPP_TOKENS_KEY` | web, worker | Oblig. | `openssl rand -base64 32`. **Distinta de `PAGOS_TOKENS_KEY`** (el validador lo exige) y la misma en web y worker |
| `ALERTAS_CODIGO_SECRET` | web, worker | Oblig. | `openssl rand -base64 32` (mínimo 16 caracteres). **El mismo valor en web y worker** (HMAC del código de verificación del celular del dueño) |

#### Servicio `migrate`

| Variable | Oblig. | Cómo se obtiene |
|---|---|---|
| `MIGRATOR_DATABASE_URL` | Oblig. | `postgres://turnia_migrator:<TURNIA_MIGRATOR_PASSWORD>@<pg>:5432/turnia` (paso 4). Solo esta tarea la recibe |

#### Servicio `web`

| Variable | Oblig. | Cómo se obtiene |
|---|---|---|
| `DATABASE_URL` | Oblig. | `postgres://turnia_app_login:<TURNIA_APP_PASSWORD>@<pg>:5432/turnia` |
| `AUTH_DATABASE_URL` | Oblig. | `postgres://turnia_auth_login:<TURNIA_AUTH_PASSWORD>@<pg>:5432/turnia` |
| `BETTER_AUTH_SECRET` | Oblig. | `openssl rand -base64 32` (mínimo 32 caracteres) |
| `BETTER_AUTH_URL` | Oblig. | `https://<dom-web>` (https obligatorio; es la base de los links de los emails, del callback de Mercado Pago y de Google) |
| `AUTH_CLIENT_IP_HEADER` | Oblig. | Header que el proxy reescribe con la IP real del cliente; con el Traefik de Coolify, `x-real-ip` (ver «Verificá el header de IP» más abajo) |
| `RESEND_API_KEY` | Oblig. | Panel de [Resend](https://resend.com) → API Keys (permiso de envío) |
| `EMAIL_FROM` | Oblig. | Remitente del dominio verificado en Resend, p. ej. `Turnia <no-reply@example.com>` |
| `BETTER_AUTH_TRUSTED_ORIGINS` | Opc. | Orígenes extra separados por comas (solo si servís la web desde más de un dominio) |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | Opc. (las dos o ninguna) | Google Cloud Console → OAuth. Redirect URI autorizada: `https://<dom-web>/api/auth/callback/google`. Sin ellas el login con Google queda deshabilitado |
| `MP_CLIENT_ID` + `MP_CLIENT_SECRET` | Opc. (las dos o ninguna) | Panel de desarrolladores de Mercado Pago → tu aplicación. Sin ellas: Mercado Pago simulado (no se cobra nada) |
| `MP_REDIRECT_URI` | Opc. | Por defecto `https://<dom-web>/api/pagos/mp/callback`; tiene que coincidir con la «Redirect URL» de la aplicación de Mercado Pago |
| `WA_APP_ID` + `WA_APP_SECRET` + `WA_EMBEDDED_SIGNUP_CONFIG_ID` | Opc. | App de Meta (paso 8). Sin la configuración de Embedded Signup, conectar WhatsApp falla cerrado |
| `WA_GRAPH_VERSION` | Opc. | Versión de Graph API (`vNN.N`); por defecto la del código |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` | Opc. | [DeepSeek](https://platform.deepseek.com). Sin clave, el asistente usa un modelo falso («modo de prueba») |
| `GROQ_API_KEY` | Opc. | [Groq](https://console.groq.com) (transcripción de audio). Sin clave, transcripción falsa |
| `ASISTENTE_RATE_LIMIT_POR_MINUTO` | Opc. | Turnos por minuto y usuario del asistente; por defecto 10 |

#### Servicio `worker`

| Variable | Oblig. | Cómo se obtiene |
|---|---|---|
| `WORKER_DATABASE_URL` | Oblig. | `postgres://turnia_worker_login:<TURNIA_WORKER_PASSWORD>@<pg>:5432/turnia` |
| `BOT_DATABASE_URL` | Oblig. | `postgres://turnia_bot_login:<TURNIA_BOT_PASSWORD>@<pg>:5432/turnia` |
| `MP_WEBHOOK_SECRET` | Oblig. | «Clave secreta» de los webhooks de la aplicación de Mercado Pago (paso 9). Hasta tener la cuenta, un valor aleatorio (`openssl rand -base64 32`) mantiene el endpoint cerrado a todo el mundo |
| `MP_NOTIFICATION_URL` | Oblig. | `https://<dom-worker>/webhooks/mercadopago` (https y ese final exactos) |
| `WA_APP_ID` | Oblig. | App ID de la app de Meta (paso 8) |
| `WA_APP_SECRET` | Oblig. | App Secret de la app de Meta (verifica la firma `X-Hub-Signature-256` de los webhooks) |
| `WA_VERIFY_TOKEN` | Oblig. | Lo inventás vos: `openssl rand -hex 24`. Es el mismo que cargás en Meta al configurar el webhook |
| `MP_CLIENT_ID` + `MP_CLIENT_SECRET` | Opc. (las dos o ninguna) | Mismas credenciales que la web. Sin ellas: Mercado Pago simulado |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` / `GROQ_API_KEY` | Opc. | Las mismas que la web: el bot de WhatsApp usa el modelo y la transcripción. Sin ellas el bot contesta «modo de prueba»: **no lo uses con clientes reales** |
| `WA_GRAPH_VERSION` | Opc. | Como en la web |
| `WA_TEMPLATE_IDIOMA` | Opc. | Idioma de las plantillas de Meta (por defecto `es_AR`) |
| `WA_TEMPLATE_LINK_SENA`, `WA_TEMPLATE_TURNO_CONFIRMADO`, `WA_TEMPLATE_RECORDATORIO`, `WA_TEMPLATE_VERIFICACION` | Opc. | Nombres de las plantillas **aprobadas por Meta** para escribir fuera de la ventana de 24 h. Sin nombre no se manda nada fuera de la ventana |
| `WA_TEMPLATE_ALERTA_SENA`, `WA_TEMPLATE_ALERTA_CANCELADO`, `WA_TEMPLATE_ALERTA_ALGO_MAL`, `WA_TEMPLATE_ALERTA_RESUMEN_DIARIO`, `WA_TEMPLATE_ALERTA_RESUMEN_SEMANAL` | Opc. | Plantillas de las alertas al dueño (ver `apps/worker/README.md`, «Panel y alertas») |

Hay más variables de ajuste fino (topes y períodos: `WA_AUDIO_MAX_BYTES`, `WEBHOOK_MAX_BYTES`, `BOT_*`, `PANEL_*`, `WORKER_HEALTH_PORT`, `WORKER_HEALTH_HOST`) con valores por defecto sensatos; están documentadas en `apps/worker/README.md` y el compose no las pasa. Para usarlas, agregalas a la sección `environment` del servicio `worker`.

**Verificá el header de IP.** `AUTH_CLIENT_IP_HEADER` solo es seguro si el proxy **pisa** ese header con la IP real del cliente (si no, cualquiera elige su propio bucket de rate limit). El Traefik de Coolify lo hace para `x-real-ip`, pero no lo pude comprobar contra una instalación real: después del primer deploy mandá varias veces `curl -H 'x-real-ip: 1.2.3.4' https://<dom-web>/api/auth/sign-in/email ...` con distintos valores falsos y comprobá que el rate limit (5 intentos por minuto) sigue contando por tu IP real y no por el valor falso. Si no es así, elegí otro header que el proxy sí reescriba.

## 6. Primer despliegue

1. *Deploy*. Coolify hace `docker compose build` de las dos imágenes (la primera vez tarda unos minutos) y arranca: `migrate` → `web` + `worker`.
2. En los logs de `migrate` no debe haber errores. Si falla con `permission denied` o `must be owner`, el paso 4 no se hizo antes de la primera migración (los objetos ya creados por otro rol no cambian de dueño: la solución más simple en una base vacía es recrearla y repetir el paso 4).
3. `web` y `worker` deben quedar *healthy*. Si un servicio se reinicia en bucle, mirá su log: el mensaje empieza con `turnia web: no se puede arrancar.` / `turnia worker: no se puede arrancar.` y dice qué variable falta o está mal, o qué login tiene demasiados privilegios.

## 7. Dominios y HTTPS

En cada servicio del recurso, campo *Domains* (incluí el puerto interno):

| Servicio | Dominio |
|---|---|
| `web` | `https://<dom-web>:3000` |
| `worker` | `https://<dom-worker>:3001` |

Guardá, *Redeploy* y comprobá desde afuera:

```sh
curl -s https://<dom-web>/api/salud        # {"status":"ok"}
curl -s https://<dom-worker>/health        # {"status":"ok","redis":"ok"}
```

Redirección HTTP→HTTPS y certificados: automáticos con Let's Encrypt (Traefik). El dominio del worker solo debería recibir `/webhooks/*` y `/health`; no expone nada más.

## 8. WhatsApp (Meta)

Necesita una app de Meta con el producto *WhatsApp* y *Embedded Signup* ([developers.facebook.com](https://developers.facebook.com)). Hasta que el negocio esté verificado y las plantillas aprobadas, WhatsApp responde solo dentro de la ventana de 24 h del cliente.

1. Copiá **App ID** y **App Secret** → `WA_APP_ID`, `WA_APP_SECRET` (web y worker; el worker no arranca en producción con WhatsApp simulado).
2. Creá la configuración de *Embedded Signup* y copiá su id → `WA_EMBEDDED_SIGNUP_CONFIG_ID` (web).
3. *WhatsApp → Configuration → Webhook*:
   - **Callback URL:** `https://<dom-worker>/webhooks/whatsapp`
   - **Verify token:** el valor de `WA_VERIFY_TOKEN`
   - Suscribí el campo **`messages`**.
   Meta hace un `GET` de verificación: si el token no coincide responde 403 y Meta lo rechaza.
4. Agregá el dominio de la web a *Valid OAuth Redirect URIs* / dominios de la app según pida Embedded Signup.
5. Creá las plantillas (link de seña, turno confirmado, recordatorio con botones «Confirmo» y «Cancelar», verificación y alertas), esperá su aprobación y poné sus nombres en las variables `WA_TEMPLATE_*` (detalle de cada una en `apps/worker/README.md`).

## 9. Mercado Pago

1. Creá una aplicación en el [panel de desarrolladores de Mercado Pago](https://www.mercadopago.com.ar/developers) → credenciales de producción → `MP_CLIENT_ID`, `MP_CLIENT_SECRET` (web y worker).
2. **Redirect URL** de la aplicación: `https://<dom-web>/api/pagos/mp/callback` (o el valor de `MP_REDIRECT_URI`).
3. *Webhooks → Modo de producción*: URL `https://<dom-worker>/webhooks/mercadopago`, evento **Pagos**. Copiá la **clave secreta** → `MP_WEBHOOK_SECRET`. `MP_NOTIFICATION_URL` es esa misma URL.
4. Redeploy. Sin `MP_CLIENT_ID`/`MP_CLIENT_SECRET` el sistema usa Mercado Pago simulado y lo avisa en el arranque del worker: no cobra nada.

## 10. Better Auth y emails

- `BETTER_AUTH_URL` = `https://<dom-web>` exactamente como lo abren los usuarios (sin barra final). Es la base de los links de verificación y de restablecimiento de contraseña.
- Verificá en Resend el dominio de `EMAIL_FROM` (SPF y DKIM) antes de abrir el registro.
- Probá el flujo completo: registro → email de verificación → ingreso → crear negocio.

## 11. Qué queda en modo simulado hasta tener las cuentas

| Sin esto… | …pasa esto |
|---|---|
| `MP_CLIENT_ID` / `MP_CLIENT_SECRET` | Mercado Pago simulado: se puede probar la reserva con seña de punta a punta, pero no se cobra nada ni se conectan cuentas reales |
| `DEEPSEEK_API_KEY` | El asistente y el bot usan un modelo falso (responde «modo de prueba») |
| `GROQ_API_KEY` | Los audios se «transcriben» con un transcriptor falso |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | No hay botón de Google |
| `WA_TEMPLATE_*` | No se manda nada fuera de la ventana de 24 h (recordatorios, alertas, links tardíos) |
| `WA_EMBEDDED_SIGNUP_CONFIG_ID` | Los negocios no pueden conectar su WhatsApp |

**No se pueden saltear en producción** (el servicio no arranca): `RESEND_API_KEY` y `EMAIL_FROM` (web), y `WA_APP_ID`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN`, `MP_WEBHOOK_SECRET` y `MP_NOTIFICATION_URL` (worker). Para `MP_WEBHOOK_SECRET` y `WA_VERIFY_TOKEN` alcanza con un valor aleatorio hasta configurar el webhook real; `WA_APP_ID` y `WA_APP_SECRET` requieren crear la app de Meta (se puede en modo desarrollo, sin verificación de negocio).

## Rotación de claves

| Secreto | Efecto de rotarlo | Cómo |
|---|---|---|
| Passwords de Postgres | Corte breve hasta redeploy | Volvé a correr `bootstrap-roles.sql` con los nuevos `TURNIA_*_PASSWORD` (hace `ALTER ROLE`), actualizá las URLs en Coolify y redeploy |
| `BETTER_AUTH_SECRET` | Cierra todas las sesiones y invalida links de email pendientes | Nuevo valor en `web` y redeploy |
| `ALERTAS_CODIGO_SECRET` | Solo invalida códigos de verificación de celular en curso | Mismo valor nuevo en `web` **y** `worker` a la vez |
| `WA_VERIFY_TOKEN`, `MP_WEBHOOK_SECRET`, `WA_APP_SECRET` | El webhook correspondiente falla hasta actualizar ambos lados | Cambiá primero en el proveedor y en Coolify casi al mismo tiempo; Meta y Mercado Pago reintentan los eventos fallidos |
| `PAGOS_TOKENS_KEY`, `WHATSAPP_TOKENS_KEY` | **Los tokens ya guardados dejan de poder descifrarse**: hoy no hay una herramienta de re-cifrado, así que cada negocio tendría que volver a conectar su cuenta de Mercado Pago / WhatsApp | Rotar solo ante una filtración. Mismo valor nuevo en `web` y `worker` |

Ante una filtración sospechada: rotá el secreto, redeploy, y revisá los logs de `web` y `worker`.

## Checks de CI y protección de `main`

El workflow `.github/workflows/ci.yml` corre en cada PR: *Lint, typecheck, test, build*, *Dependency audit*, *Secret scan (gitleaks)*, *Static analysis (Semgrep)* y *Docker images (build only)* (construye las dos imágenes sin publicarlas). Para que el merge **exija** esos checks hay que activarlo en GitHub (no se puede desde el repo): *Settings → Branches → Branch protection rule* para `main` → *Require a pull request before merging* + *Require status checks to pass* y marcar esos cinco jobs.

## Actualizar y volver atrás

- **Actualizar:** merge a `main` y *Deploy* en Coolify (o activá el deploy automático por webhook de GitHub). `migrate` corre en cada deploy y es idempotente.
- **Volver atrás:** redeploy del commit anterior. Las migraciones **no** se revierten solas: si una migración nueva ya se aplicó, restaurá el backup de Postgres o escribí una migración correctiva.

## Verificación del despliegue (lista corta)

- [ ] `https://<dom-web>/api/salud` y `https://<dom-worker>/health` responden `ok`.
- [ ] Logs de `migrate` sin errores; `web` y `worker` *healthy*.
- [ ] El worker no imprime avisos de «DESACTIVADOS» ni de modo simulado que no esperabas.
- [ ] Meta verificó el webhook (`messages` suscrito) y un mensaje de prueba llega al worker.
- [ ] Un backup de Postgres se restauró con éxito en una base de prueba.
- [ ] Puertos de Postgres y Redis no publicados; panel de Coolify solo por HTTPS.
