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
| T1 | S3, S6–S9 | `packages/core/pagos`: reglas puras (estados de turno/pago con `pendiente_sena`, vencimiento, decisión de reembolso cliente vs negocio, idempotencia), verificación de `x-signature` de MP y cifrado/descifrado de tokens | worker | 3212c47, 09fb959 |
| T2 | S1, S3, S6 | `packages/db`: `turno.estado = pendiente_sena` + `vence_at` (en la constraint y la máquina de estados del trigger), tablas `mp_cuenta` (tokens cifrados), `pago`, `webhook_evento` (idempotencia), RLS; operaciones `reservarConSena`, `confirmarPago`, `vencerPendientes`, `registrarReembolso` | worker + verify (Risk: items 1, 2 y 4) | d5a29b9, 61220f9, 54cbb66 |
| T3 | S1, S2, S5, S9, S10 | `packages/pagos` (nuevo): proveedor MP real por `fetch` (OAuth exchange/refresh, crear link de pago, consultar pago, reembolsar) y proveedor simulado | worker + verify (Risk: items 2 y 5) | 21f4865 |
| T4 | S2, S4 | `apps/web`: conectar/desconectar Mercado Pago (OAuth con `state` anti-CSRF) en el panel y estado de pagos de los turnos | worker + verify (Risk: item 2) | — |
| T5 | S1, S3, S4, S6–S8 | Webhook de MP (firma verificada, Zod, encolado) y jobs en `apps/worker`: confirmar pago consultando a MP, vencer pendientes a los 30 min, reembolsar al cancelar | worker + verify (Risk: items 1, 2 y 4) | — |

No objetivos: cuotas, comisión de Turnia, suscripción, link de pago enviado por WhatsApp (Fase 5).

## Log

- **L1** — Pedido: "Fase 4: Mercado Pago, con modo simulado (Recomendado)" (tras cerrar la Fase 3 con #17, f1772fd).
- **L2** — Respuestas: seña pendiente "Se reserva 30 min; si no paga, se libera (Recomendado)"; reembolso "Automático por Mercado Pago (Recomendado)"; cancela el negocio "Sí, siempre y automático (Recomendado)"; comisión "No por ahora (Recomendado)".
- **L3** — T1 (3212c47): estados con `pendiente_sena`, vencimiento (5–1440 min), `decidirReembolso` (negocio siempre, cliente según plazo, pago tardío → reembolso), `verificarFirmaMP` (manifest documentado, `timingSafeEqual`, tolerancia anti-replay, nunca lanza), AES-256-GCM para tokens, `claveIdempotencia`. Decisión del parent: un reembolso fallido se reintenta con tope. T2 (d5a29b9, 61220f9; worktree): migración 0012 (enum recreado con `pendiente_sena`, `vence_at = min(ahora + plazo, inicio)`, `mp_cuenta`, `pago`, `webhook_evento`, rol `turnia_worker`), `reservarConSena`, `confirmarPago`, `vencerPendientes`, reembolsos; se adaptaron 2 tests de migración escalonada (sin tocar aserciones). T3 (21f4865; worktree): paquete `@turnia/pagos` con MP por `fetch` (OAuth + PKCE opcional, preferencias, pagos, reembolsos, Zod en cada respuesta, errores sin secretos, timeout 10 s) y simulado; **sin RED observado** (código antes que tests).
- **L4** — Verificador independiente de T1–T3 (cortado una vez por cuota y retomado): sin bloqueantes; firma, cifrado, aislamiento, roles, migración con datos y carreras **MET** (suite de pagos 5/5). MP confirmado contra la doc: OAuth con PKCE, `/oauth/token`, reembolsos (`X-Idempotency-Key`, total sin `amount`); **sin confirmar** (404 en la doc): campos de `/checkout/preferences` (`expires`, `expiration_date_to`) y de `GET /v1/payments/{id}`. Confirmó las dos inconsistencias (reintento de reembolso core vs db; pago duplicado solo informado) y advirtió sobre los grants del worker. Ramas integradas en `feat/fase-4-pagos` (6cb4943, 698fbe1). Correcciones con RED (09fb959, 54cbb66): reintento de reembolso hasta 5 intentos en core y db con test que sincroniza ambas tablas de transiciones; pago duplicado y monto distinto → fila propia en `reembolso_pendiente` (índice único parcial para un solo pago vigente por turno); `turnia_worker` con grants por columna (sin nombre ni teléfono del cliente); test de upgrade desde 0011 con datos. Riesgos aceptados y documentados: un worker comprometido puede reescribir tokens cifrados y aprobar pagos; staff puede mover una seña pagada vía reprogramar. 18/18 (core 175, db 271, pagos 41, ai 61, web 111, worker 23); Semgrep 0.
