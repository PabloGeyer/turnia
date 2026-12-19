# @turnia/web

Next.js (App Router): panel del comerciante y autenticación (Better Auth).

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
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | No | Credenciales de Google OAuth (T6b). Si falta cualquiera de las dos, el login con Google queda deshabilitado y el botón no se muestra. |

`DATABASE_URL` (ver `packages/db/README.md`) también aplica acá si algún código
de `apps/web` usa `@turnia/db` fuera del servidor de auth.

## Autenticación

Implementada con [Better Auth](https://www.better-auth.com) sobre la tabla
`usuario` existente (ver `packages/db/README.md`, sección "Autenticación"):

- Email + contraseña (mínimo 10 caracteres, hash scrypt por defecto de Better Auth).
- Link mágico por email.
- Verificación de email obligatoria: sin sesión hasta verificar.
- Recuperación de contraseña por email.
- Sesiones por cookies `httpOnly` (`Secure` en producción, `SameSite=Lax` por defecto de Better Auth).
- Rate limiting en memoria (ver `src/server/auth/config.ts`: una sola instancia
  de Next.js hoy, así que no hace falta coordinar estado entre procesos;
  revisar cuando haya más de una instancia).
- Google OAuth (T6b): deshabilitado hasta tener credenciales reales.
- Código por WhatsApp (T6c): fuera de alcance, Fase 5.

Páginas: `/registro`, `/ingresar`, `/verificar-email`, `/olvide-contrasena`,
`/restablecer-contrasena`, y `/panel` (protegida: redirige a `/ingresar` sin
sesión verificada). Los formularios de login y recuperación de contraseña dan
siempre el mismo mensaje genérico, para no revelar si un email está
registrado.

## Tests

Tests de integración (Vitest) contra un Postgres real, con el mismo patrón de
base temporal que `packages/db` (ver ahí). Requieren Postgres levantado:

```sh
docker compose up -d --wait
pnpm --filter @turnia/web test
```
