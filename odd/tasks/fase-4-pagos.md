# Fase 4 — Mercado Pago (señas)

El comerciante conecta su cuenta de Mercado Pago por OAuth; al reservar con seña el turno queda pendiente hasta que el cliente paga por un link; los webhooks confirman el pago de forma idempotente y las cancelaciones disparan el reembolso según la regla. Sin credenciales reales todavía: todo corre con un proveedor simulado.
Plan general: `docs/PLAN.md`. Fases anteriores: `odd/tasks/fase-2-motor-turnos.md`, `odd/tasks/fase-3-asistente.md`.

## Specs

- **S1** — Alcance (PLAN): "OAuth del comerciante, links de pago de seña, webhooks idempotentes, estados de pago y reembolsos según la regla configurada."
- **S2** — Pagos (PLAN): "Mercado Pago por OAuth: el comerciante cobra directo en su cuenta".
- **S3** — Seguridad (PLAN): "Verificar la firma de cada webhook (`X-Hub-Signature-256` de Meta, `x-signature` de Mercado Pago) y procesarlos de forma idempotente." y "Cifrar en la base de datos los tokens de Mercado Pago y de WhatsApp de cada negocio." y "Validar con Zod toda entrada externa: formularios, API, webhooks y salidas de la IA."
- **S4** — Arquitectura (PLAN): "apps/web       Next.js: panel del comerciante, chat del asistente, OAuth de Mercado Pago y Meta" y "apps/worker    BullMQ: webhooks de WhatsApp y Mercado Pago, recordatorios, alertas".
- **S5** — Ejemplo (README): "Bot:     Para confirmarlo, aboná la seña de $3.000 acá: [link de Mercado Pago]".
- **S6** — Seña pendiente: "Se reserva 30 min; si no paga, se libera (Recomendado)" — "El turno queda \"pendiente de seña\"; vencido el plazo se cancela solo y el horario vuelve a estar libre. Plazo configurable."
- **S7** — Reembolso: "Automático por Mercado Pago (Recomendado)" — "Turnia pide el reembolso a MP apenas se cancela; el negocio ve el estado."
- **S8** — Cancela el negocio: "Sí, siempre y automático (Recomendado)" — "Sin importar el plazo, porque el cliente no tuvo la culpa."
- **S9** — Comisión: "No por ahora (Recomendado)" — "El negocio cobra el 100% (menos lo que cobra MP); Turnia se cobra por suscripción más adelante."
- **S10** — Credenciales: sin app de desarrollador de Mercado Pago todavía (Fase 0 pendiente: "App de desarrollador en Mercado Pago con usuarios de prueba."); se arma con un proveedor simulado, igual que la Fase 3 ("con modo simulado").

Decisiones técnicas del agente: el webhook nunca se cree por su contenido (se consulta el pago a MP con el token del negocio antes de cambiar estados); cliente HTTP propio con `fetch` (sin SDK de MP); tokens cifrados con AES-256-GCM y clave en `PAGOS_TOKENS_KEY`; un turno `pendiente_sena` ocupa el horario (entra en la exclusion constraint) hasta que vence.

## Tasks

| ID | Specs | Tarea | Ruta | Commit |
|---|---|---|---|---|
| T1 | S3, S6–S9 | `packages/core/pagos`: reglas puras (estados de turno/pago con `pendiente_sena`, vencimiento, decisión de reembolso cliente vs negocio, idempotencia), verificación de `x-signature` de MP y cifrado/descifrado de tokens | worker | — |
| T2 | S1, S3, S6 | `packages/db`: `turno.estado = pendiente_sena` + `vence_at` (en la constraint y la máquina de estados del trigger), tablas `mp_cuenta` (tokens cifrados), `pago`, `webhook_evento` (idempotencia), RLS; operaciones `reservarConSena`, `confirmarPago`, `vencerPendientes`, `registrarReembolso` | worker + verify (Risk: items 1, 2 y 4) | — |
| T3 | S1, S2, S5, S9, S10 | `packages/pagos` (nuevo): proveedor MP real por `fetch` (OAuth exchange/refresh, crear link de pago, consultar pago, reembolsar) y proveedor simulado | worker + verify (Risk: items 2 y 5) | — |
| T4 | S2, S4 | `apps/web`: conectar/desconectar Mercado Pago (OAuth con `state` anti-CSRF) en el panel y estado de pagos de los turnos | worker + verify (Risk: item 2) | — |
| T5 | S1, S3, S4, S6–S8 | Webhook de MP (firma verificada, Zod, encolado) y jobs en `apps/worker`: confirmar pago consultando a MP, vencer pendientes a los 30 min, reembolsar al cancelar | worker + verify (Risk: items 1, 2 y 4) | — |

No objetivos: cuotas, comisión de Turnia, suscripción, link de pago enviado por WhatsApp (Fase 5).

## Log

- **L1** — Pedido: "Fase 4: Mercado Pago, con modo simulado (Recomendado)" (tras cerrar la Fase 3 con #17, f1772fd).
- **L2** — Respuestas: seña pendiente "Se reserva 30 min; si no paga, se libera (Recomendado)"; reembolso "Automático por Mercado Pago (Recomendado)"; cancela el negocio "Sí, siempre y automático (Recomendado)"; comisión "No por ahora (Recomendado)".
