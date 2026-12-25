# Deploy — preparar la puesta en producción (T9)

Dejar Turnia lista para levantarse en un VPS con Coolify: imágenes Docker de web y worker, migraciones con el rol correcto, roles y permisos de Postgres, todas las variables documentadas y validadas al arrancar, y un manual paso a paso. El deploy real queda para cuando el usuario tenga el VPS y las cuentas.
Plan general: `docs/PLAN.md`. Tarea original: `odd/tasks/fase-1-fundaciones.md` T9.

## Specs

- **S1** — Despliegue (README / PLAN): "Docker; Railway / Fly.io para empezar"; hosting: "lo que mas me recomiendes" → recomendado VPS Hetzner + Coolify/Dokploy (`docs/PLAN.md`).
- **S2** — Panel: "Coolify (Recomendado)" — "El más usado y documentado; levanta docker-compose, maneja dominios, HTTPS, variables y backups de Postgres desde una web."
- **S3** — Seguridad pendiente acumulada en las fases (Logs de `odd/tasks/*`): `DATABASE_URL` de la app no puede ser superusuario; `REVOKE TEMPORARY ON DATABASE <base> FROM PUBLIC`; el rol migrador debe poder crear `btree_gist` y ser dueño de tablas, tipos enum y funciones; roles de login separados para `turnia_app`, `turnia_auth`, `turnia_worker` y el bot (`BOT_DATABASE_URL`); claves obligatorias en producción (`BETTER_AUTH_SECRET`, `PAGOS_TOKENS_KEY`, `WHATSAPP_TOKENS_KEY`, `ALERTAS_CODIGO_SECRET`, `MP_WEBHOOK_SECRET`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN`, entre otras).
- **S4** — CI (Fase 1, S8): "todo cambio entra por pull request a `main`, y el merge requiere que pasen lint, typecheck, tests, build y los chequeos de seguridad".

Decisiones técnicas del agente: imágenes multi-stage con usuario no root y healthcheck; Postgres y Redis como servicios administrados por Coolify (no dentro del compose de la app); las migraciones corren como un job aparte con el rol migrador antes de levantar web y worker; ningún secreto en el repo ni en las imágenes.

## Tasks

| ID | Specs | Tarea | Ruta | Commit |
|---|---|---|---|---|
| T1 | S1, S2 | Dockerfiles de `apps/web` (Next standalone) y `apps/worker`, `.dockerignore`, healthchecks, usuario no root | worker + verify (Risk: item 5) | d28ccf2 |
| T2 | S2, S3 | `docker-compose.prod.yml` para Coolify (web, worker, job de migraciones), script SQL de bootstrap de roles y permisos, runner de migraciones con el rol migrador | worker + verify (Risk: items 2 y 5) | 2a8a820 |
| T3 | S3 | Validación de variables al arrancar (web y worker fallan con un mensaje claro si falta algo en producción) y checklist completo en `docs/DEPLOY.md` con el manual de Coolify (DNS, HTTPS, webhooks de Meta y Mercado Pago, backups, rotación de claves) | worker | f56b8d4 |
| T4 | S4 | CI: construir las imágenes Docker en cada PR (sin publicarlas) | worker + verify (Risk: item 5) | e3abc1b + retoques |

No objetivos: el deploy real, publicar imágenes en un registry, monitoreo externo.

## Log

- **L1** — Pedido: "Preparar el deploy (Recomendado)" (tras cerrar la Fase 6 con #23, a2950f3).
- **L2** — Respuesta: panel "Coolify (Recomendado)".
- **L3** — T1–T4 (d28ccf2, 2a8a820, f56b8d4, e3abc1b): imágenes de web (Next standalone) y worker sobre `node:22.24.0-bookworm-slim` fijada por digest, uid 1000, sin dependencias de desarrollo ni source maps, healthcheck (`/api/salud`, `/health`); `docker-compose.prod.yml` (migraciones antes de web/worker, variables por servicio, `read_only`/`cap_drop`/`no-new-privileges`; Postgres y Redis externos); `bootstrap-roles.sql` (idempotente, sin passwords en el archivo, logins de ejecución sin SUPERUSER ni BYPASSRLS y sin CREATE/TEMP). Hallazgo: el rol migrador necesita `BYPASSRLS` (la migración 0009 escribe `feriado` con RLS forzado); solo lo usa el job de migraciones. Validación de variables y roles al arrancar (un solo mensaje con los nombres, nunca valores; rechaza logins superusuario/BYPASSRLS); `docs/DEPLOY.md` (manual de Coolify en español); CI construye las imágenes en cada PR. Compose completo probado en local con roles reales.
- **L4** — Verificador: S1–S4 e items 2 y 5 **MET**, sin bloqueantes (sin secretos en las capas, roles correctos tras dos corridas, ningún valor secreto en los mensajes de arranque, variables leídas = validadas/documentadas). Retoques del parent: Dependabot para las imágenes base, `.dockerignore` sin bases locales, CI verifica que las imágenes no traigan `.env`, source maps ni claves, y el arranque de web movido a `instrumentation-node.ts` para no exponer `process.exit` al bundle edge (imagen reconstruida: sigue negándose a arrancar sin variables). Sin probar: Coolify real y que su proxy pise la IP del cliente. 21/21 (core 342, db 519 + 7 skipped sin `psql` local, ai 372, web 290, worker 268); actionlint OK.
