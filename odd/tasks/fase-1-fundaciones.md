# Fase 1 — Fundaciones

Base técnica de Turnia: monorepo, base de datos multi-tenant, autenticación, negocios con selector, worker, CI y deploy.
Plan general: `docs/PLAN.md`. Visión: `README.md`.

## Specs

- **S1** — Repositorio: "Monorepo pnpm/Turborepo (Recomendado)" — "apps/web (Next.js), apps/worker (BullMQ + webhooks), packages/core (motores, esquemas, IA)."
- **S2** — Stack (README): "Backend y frontend | TypeScript (Node.js + Next.js)", "Base de datos | PostgreSQL", "Colas y tareas programadas | Redis + BullMQ".
- **S3** — Modelo de datos (README): "Todo cuelga del **negocio**, no del usuario. Esto permite varios negocios por cuenta y, más adelante, varios usuarios por negocio (por ejemplo, dos barberos o una secretaria)."
- **S4** — Varios negocios (README): "Un mismo comerciante puede tener varios negocios (por ejemplo, una peluquería y un consultorio) y pasar de uno a otro con un selector. Cada negocio es independiente".
- **S5** — Privacidad (README): "Los datos de cada negocio están aislados (arquitectura **multi-tenant**)."
- **S6** — Cuentas (README, Etapa 1): "cuentas con varios negocios".
- **S8** — Seguridad y CI: "antes de seguir tnene en cuenta de ir trabajando con n codigo seguro usando el CL para que se ejecuntan todas las pruebas antes aprobar el merge por ejmeplo" → todo cambio entra por pull request a `main`, y el merge requiere que pasen lint, typecheck, tests, build y los chequeos de seguridad (secretos, dependencias, análisis estático).
- **S9** — Autenticación (respuestas del usuario): login con "Email + contraseña", "Link mágico por email", "Google" y "Código por WhatsApp"; envío de emails con "Resend (Recomendado)"; verificación de email: "Sí (Recomendado)" (obligatoria antes de usar la cuenta).
- **S7** — Despliegue: "Docker; Railway / Fly.io para empezar" (README); hosting: "lo que mas me recomiendes" → recomendado VPS Hetzner + Coolify/Dokploy (`docs/PLAN.md`).

## Tasks

| ID | Specs | Tarea | Ruta | Commit |
|---|---|---|---|---|
| T1 | S1, S2 | Scaffold del monorepo: pnpm, Turborepo, TypeScript estricto, Biome, Vitest; `apps/web`, `apps/worker`, `packages/{core,db,ai}` que compilan; hooks locales (lint + gitleaks en pre-commit) | inline | e4141ce |
| T2 | S8 | Pipeline de CI en GitHub Actions: lint, typecheck, tests, build; gitleaks (secretos), `pnpm audit` (dependencias), Semgrep (análisis estático); Dependabot | inline + verify (Risk: item 5, CI) | 06fe12d, 6230879 |
| T3 | S8 | Protección de `main`: PR obligatorio y checks de T2 requeridos para mergear | inline (configuración de GitHub, sin código) | settings 2026-12-18 |
| T4 | S2, S3 | `packages/db`: Postgres y Redis con docker compose local, Drizzle, esquema usuario / negocio / membresía, migraciones; tests con Postgres de servicio en CI | worker (context backstop) | 6996486 |
| T5 | S5 | Aislamiento multi-tenant: `negocio_id` + políticas RLS y tests que prueben que un negocio no lee datos de otro | worker + verify (Risk: item 2, seguridad) | 241b01f (#3), cabc050 (#4) |
| T6 | S6, S9 | Autenticación con Better Auth en `apps/web`: email + contraseña, link mágico, verificación de email obligatoria, recuperación de contraseña, sesiones, rate limit; adaptador de email (consola en desarrollo, Resend si hay API key); Google habilitado solo si hay credenciales | worker + verify (Risk: item 2, seguridad) | — |
| T6b | S9 | Activar Google OAuth con credenciales reales y probarlo de punta a punta | inline; bloqueada por credenciales de Google del usuario | — |
| T6c | S9 | Login con código por WhatsApp | Fase 5; bloqueada por WhatsApp Business | — |
| T7 | S3, S4, S6 | Crear negocios, listarlos y selector de negocio activo en el panel | inline | — |
| T8 | S1, S2 | `apps/worker`: proceso BullMQ con conexión a Redis, cola de ejemplo y healthcheck | inline | — |
| T9 | S7 | Dockerfiles de web y worker; deploy en VPS con Coolify/Dokploy (requiere cuenta y acceso del usuario) | inline; bloqueada por acceso | — |

## Log

- **L1** — Pedido original: "Lee el Redmi y vamos planteando el proyecto. Hazme todas las preguntas que necesitas para hacer el plan de desarrolo herramientas t lo que sea, lo que esta en le redmi es la idea que tengo del proyecto"
- **L2** — Respuestas: rubro "Peluquería / barbería"; "Solo yo, full-time"; "Validar con pilotos reales"; stack "Lo domino"; WhatsApp "Tech Provider de Meta desde el inicio"; Meta "Nada todavía"; Mercado Pago "OAuth (marketplace)"; pilotos "Todavía ninguno"; entidad "Nada todavía" → luego "Lo tengo que pensar"; IA "deepSeek"; presupuesto "Menos de USD 50"; MVP "Sí: MVP núcleo + MVP+ (Recomendado)"; hosting "lo que mas me recomiendes"; repo "Monorepo pnpm/Turborepo (Recomendado)".
- **L3** — Aprobación para guardar el plan y armar las tareas de la Fase 1: "dale".
- **L4** — Requisito nuevo: "antes de seguir tnene en cuenta de ir trabajando con n codigo seguro usando el CL para que se ejecuntan todas las pruebas antes aprobar el merge por ejmeplo". Se agrega S8; el CI pasa a ser la T2 (desde el inicio) y se agrega la protección de `main` (T3). Evidencia: `origin` = github.com/PabloGeyer/turnia, repo privado, rama por defecto `main`.
- **L5** — Protección de `main`: el usuario eligió "Hacer el repo público" (pendiente de confirmación final antes de cambiar la visibilidad). Arranque aprobado: "Sí, arrancá".
- **L6** — Ajustes de T2: se quitó `p/secrets` de Semgrep (el guard del harness lo bloquea como ruta sensible; gitleaks cubre secretos). Semgrep marcó endurecimiento de supply chain: se aplicó `minimumReleaseAge: 10080`, `blockExoticSubdeps`, `trustPolicy: no-downgrade` y cooldown de Dependabot; las dependencias se fijaron a versiones publicadas antes del corte de 7 días. Local: 15/15 tareas turbo, Semgrep 0 hallazgos, actionlint OK, audit limpio, gitleaks sin fugas; hook pre-commit probado bloqueando un token falso.
- **L7** — Pedido: "continua con lo que estbas haciedo peor no te olvides del CI".
- **L8** — PR #1 abierto (borrador) con aprobación "Sí, push + PR". CI en GitHub: los 4 jobs en SUCCESS (run 50413289383).
- **L9** — Confirmación final "Sí, hacerlo público y proteger main": repo PUBLIC; protección de `main` con los 4 checks requeridos (strict), PR obligatorio, enforce_admins, historial lineal, sin force push ni borrado, conversaciones resueltas. Activados: secret scanning + push protection, alertas de Dependabot, reporte privado de vulnerabilidades.
- **L10** — Verificador independiente de T2 (gentle-ai-verify): S8 **MET**. Install con lockfile congelado, lint, 15/15 tareas, actionlint, audit OK; actions fijadas por SHA verificadas contra los tags; sin inyección de scripts ni secretos expuestos a forks; cada job falla ante hallazgos; run real 50413289383 en verde. El cambio a público que observó fue intencional (L9).
- **L11** — PR #1 mergeado por el usuario (squash, b8c6b8a) tras "listo". T4 delegado a worker por el límite de contexto: S2, S3 cubiertos; 7 tests de integración en verde (RED observado antes); Postgres como servicio en el job `quality` del CI. `pnpm audit`: 1 moderada (esbuild vía drizzle-kit, solo desarrollo), bajo el umbral high.
- **L12** — T5 implementado por worker (6fb1299); PR #3 en borrador con CI verde (19/19). Verificador independiente: S5 **NOT MET**: las políticas SELECT de `negocio` y `membresia` (`0001_rls_multi_tenant.sql:131-136, 150-155`) permiten leer con solo fijar `app.negocio_id`, sin verificar membresía (lectura cruzada entre negocios). Escrituras, escalada de rol, search_path, BYPASSRLS y fail-closed: defendidos. Recomendaciones: resetear GUCs al devolver conexiones al pool, aclarar en README que el SQL no es re-ejecutable a mano, evitar negocio sin dueño.
- **L13** — Corrección b49529c: SELECT exige membresía (`es_miembro`); test de regresión con RED observado; reset de GUCs al devolver conexiones al pool. Re-verificación independiente: S5 **MET** (22/22 tests, matriz adversarial sin regresiones, hook del pool sin carrera por orden FIFO de la conexión). Pendiente para T7: evitar negocio sin dueño.
- **L14** — El PR #3 se mergeó (00:28, por el usuario) con 6fb1299, antes de la corrección: `main` quedó con las políticas SELECT vulnerables (sin despliegue ni datos reales). Corrección en `fix/rls-select-membership`: la `0001` queda igual que en `main` y la migración nueva `0002_rls_select_requires_membership` reemplaza `negocio_select` y `membresia_select`. RED: sin la 0002 falla el test de regresión (21/22); GREEN 22/22, 15/15 tareas, Semgrep 0 hallazgos.
- **L15** — PR #4 (cabc050): CI en verde (run 50423383211). Verificador independiente: S5 **MET**: 0001 idéntica a `main`, cadena Drizzle consistente; camino de actualización 0001→0002 cierra la lectura cruzada (reproducida antes, 0 filas después); instalación desde cero con las políticas verificadas; 22/22 tests; Semgrep 0 hallazgos.
- **L16** — CI del PR #4 falló en `quality` (run 50423763906): carrera real entre los dos archivos de tests de integración que migran en paralelo bases distintas del mismo cluster; el `CREATE ROLE turnia_app` de la 0001 (chequear-y-crear) choca con `duplicate key ... pg_authid_rolname_index` cuando el rol aún no existe. Reproducido en local (2/3 corridas con el rol borrado). Corrección sin tocar la 0001 (ya en `main`): `globalSetup` de Vitest crea el rol una vez antes de los archivos de test. GREEN 5/5 desde rol inexistente.
- **L17** — PR #4 mergeado (5293dc2) tras "listo". Respuestas para T6: login "Email + contraseña, Link mágico por email, Google, Código por WhatsApp"; emails "Resend (Recomendado)"; verificación "Sí (Recomendado)". Sin dominio todavía: Resend queda detrás de un adaptador (consola en desarrollo). Google requiere credenciales (T6b); WhatsApp pasa a la Fase 5 (T6c).
- **L18** — T6: el worker se cortó por cuota y se retomó; 3 commits (db: tablas de Better Auth, rol `turnia_auth`, `pool.on('error')`, adaptador de email; web: servidor de Better Auth + tests; web: páginas). Su guard no le permite `rebase`: lo hizo el parent sobre `origin/main` (57a7a7a) sin conflictos. Se expuso `@turnia/db/testing` y se envolvieron los pools de tests de `apps/web`. Carrera nueva encontrada: Turbo corre los tests de `db` y `web` en paralelo y los dos `globalSetup` creaban los roles a la vez (reproducido 1/3). Corrección: `ensureTestRoles()` compartida con `pg_advisory_xact_lock`; 5/5 en paralelo desde roles inexistentes. `pnpm check`: core 9, db 24, web 19; 15/15 tareas; Semgrep 0.
