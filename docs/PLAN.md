# Turnia — Plan de desarrollo (v1)

> Plan acordado el 2026-12-18 a partir de la visión del [README](../README.md). Es un documento vivo: se actualiza cuando cambia una decisión.

## Decisiones

| Tema | Decisión |
|---|---|
| Rubro inicial | Barbería / peluquería |
| Equipo | Un desarrollador, full-time |
| Objetivo de la primera versión | Validar con pilotos reales (a conseguir) |
| WhatsApp | Tech Provider de Meta con Embedded Signup |
| Pagos | Mercado Pago por OAuth: el comerciante cobra directo en su cuenta |
| IA (agentes) | DeepSeek, detrás de una capa de abstracción de proveedor |
| Audio (speech-to-text) | Whisper vía Groq (DeepSeek no transcribe) |
| Repositorio | Monorepo con pnpm y Turborepo |
| Presupuesto | Menos de USD 50 por mes durante los pilotos |
| Entidad legal | Pendiente (se recomienda monotributo) |

## Infraestructura

**VPS en Hetzner (~USD 5-10) con Coolify o Dokploy.** Deploy desde git y HTTPS automático, con Postgres, Redis, la app web y el worker en el mismo servidor. El worker de BullMQ necesita un proceso siempre activo, algo que los free tiers serverless no resuelven bien. Los backups de Postgres van a Cloudflare R2 o Backblaze B2.

Costo estimado durante los pilotos:

| Concepto | USD/mes |
|---|---|
| VPS | ~8 |
| DeepSeek + Groq (pocos pilotos) | ~5-15 |
| Dominio | ~1 |
| WhatsApp: plantillas fuera de la ventana de 24 h | variable, por mensaje |

Los recordatorios usan plantillas pagas por mensaje, así que su costo tiene que entrar en el precio de la suscripción.

## Herramientas

| Área | Herramienta |
|---|---|
| Web | Next.js (App Router), Tailwind CSS, shadcn/ui |
| Base de datos | PostgreSQL + Drizzle ORM |
| Multi-tenant | `negocio_id` en cada tabla + Row Level Security de Postgres |
| Validación | Zod: un mismo esquema para la configuración de la IA, las tools de los agentes y la API |
| Autenticación | Better Auth |
| Colas y tareas programadas | Redis + BullMQ |
| IA | Vercel AI SDK (DeepSeek como proveedor compatible con OpenAI) |
| Calidad | Vitest, Playwright, Biome, GitHub Actions |
| Observabilidad | Sentry (plan gratuito) |

## Seguridad y calidad

Regla de trabajo: **nada entra a `main` sin pull request y sin que pase todo el CI.**

**Pipeline (GitHub Actions, en cada PR):**

| Chequeo | Herramienta |
|---|---|
| Formato y lint | Biome |
| Tipos | `tsc --noEmit` (TypeScript estricto) |
| Tests unitarios e integración | Vitest, con Postgres y Redis como servicios |
| Build | Turborepo |
| Secretos filtrados | gitleaks (también como hook local de pre-commit) |
| Dependencias vulnerables | `pnpm audit` + Dependabot |
| Análisis estático de seguridad | Semgrep (reglas OWASP / TypeScript) |
| Tests E2E (desde que haya UI) | Playwright |

**Prácticas de código seguro:**

- Validar con Zod toda entrada externa: formularios, API, webhooks y salidas de la IA.
- Verificar la firma de cada webhook (`X-Hub-Signature-256` de Meta, `x-signature` de Mercado Pago) y procesarlos de forma idempotente.
- Cifrar en la base de datos los tokens de Mercado Pago y de WhatsApp de cada negocio.
- Aislamiento multi-tenant con RLS, y tests que lo prueben.
- Secretos solo en variables de entorno; nunca en el repo ni en los logs.
- Rate limiting en login y en endpoints públicos; headers de seguridad (CSP, HSTS).
- Lockfile commiteado, dependencias mínimas y revisión de Dependabot.
- Las tools de los agentes de IA validan permisos y negocio; el modelo nunca accede directo a la base.

## Estructura del monorepo

```
apps/web       Next.js: panel del comerciante, chat del asistente, OAuth de Mercado Pago y Meta
apps/worker    BullMQ: webhooks de WhatsApp y Mercado Pago, recordatorios, alertas
packages/core  Motores de reglas (turnos, señas), esquemas Zod, tools de los agentes
packages/db    Esquema Drizzle, migraciones, políticas RLS
packages/ai    Abstracción de LLM y STT, prompts, evals
```

## Fases

### Fase 0 — Trámites y validación (semana 1, en paralelo con todo)

Es el camino crítico, porque la verificación de Meta tarda semanas.

- [ ] Entidad legal (monotributo recomendado).
- [ ] Dominio y landing mínima con política de privacidad y términos (Meta los exige).
- [ ] Business Manager de Meta, app de desarrollador y número de prueba de WhatsApp.
- [ ] Verificación del negocio en Meta y solicitud de Tech Provider.
- [ ] App de desarrollador en Mercado Pago con usuarios de prueba.
- [ ] Entrevistas con 5 a 10 barberías: cómo dan turnos hoy, si cobran seña, cuánto pagarían.

### Fase 1 — Fundaciones

Monorepo, CI con chequeos de seguridad y protección de `main` (desde el primer día), base de datos con RLS, autenticación, modelo Usuario → Negocio, selector de negocios, worker base y deploy. Tareas en [`odd/tasks/fase-1-fundaciones.md`](../odd/tasks/fase-1-fundaciones.md).

### Fase 2 — Motor de turnos (sin IA)

Servicios, profesionales, horarios, feriados, cálculo de disponibilidad, reserva, cancelación y reglas de seña. Es la parte más testeada del sistema. La doble reserva se evita con un exclusion constraint en Postgres.

### Fase 3 — Asistente de configuración (web)

Chat con texto y audio. El asistente produce la configuración JSON, que se valida con Zod, se muestra como diff y se aplica solo con confirmación del comerciante. Incluye un set de evals con conversaciones reales para medir si DeepSeek alcanza.

### Fase 4 — Mercado Pago

OAuth del comerciante, links de pago de seña, webhooks idempotentes, estados de pago y reembolsos según la regla configurada.

### Fase 5 — Bot de WhatsApp

Webhook, Embedded Signup, ventana de 24 h, plantillas aprobadas, audios de clientes y derivación a una persona. El bot actúa solo a través de las tools del motor.

### Fase 6 — Panel y alertas

Ingresos, turnos y ausentismo. Alertas por WhatsApp de seña recibida y turno cancelado. Recordatorio del día anterior.

### Fase 7 — Pilotos

Onboarding asistido, métricas de uso y ajustes.

### MVP+

- Asistente de Turnia por WhatsApp.
- Cobro de la suscripción de Turnia (Mercado Pago Suscripciones; requiere poder facturar).

## Riesgos

| Riesgo | Impacto | Mitigación |
|---|---|---|
| Verificación de Meta sin entidad legal | Bloquea producción, no desarrollo | Resolver la Fase 0 ya; desarrollar con el número de prueba |
| Calidad de DeepSeek en tool calling en español rioplatense | Bot o asistente poco confiables | Evals en la Fase 3; capa de abstracción para cambiar de modelo |
| Construir de más sin pilotos | Tiempo perdido | Entrevistas en la Fase 0; MVP dividido en núcleo y MVP+ |
| DeepSeek procesa datos en China (Ley 25.326) | Transferencia internacional de datos personales | Aceptable para barberías; el modo salud usará otro proveedor |
