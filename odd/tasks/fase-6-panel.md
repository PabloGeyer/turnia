# Fase 6 — Panel y alertas

El comerciante ve sus números (ingresos, turnos, ausentismo) y recibe alertas por WhatsApp; los clientes reciben el recordatorio del día anterior con botones para confirmar o cancelar. Sin WhatsApp Business ni DeepSeek reales todavía: todo corre con proveedores simulados.
Plan general: `docs/PLAN.md`. Fases anteriores: `odd/tasks/fase-2-motor-turnos.md`, `odd/tasks/fase-4-pagos.md`, `odd/tasks/fase-5-bot.md`.

## Specs

- **S1** — Alcance (PLAN): "Ingresos, turnos y ausentismo. Alertas por WhatsApp de seña recibida y turno cancelado. Recordatorio del día anterior."
- **S2** — Estadísticas (README): "Pocas métricas, pensadas para decidir: - Ingresos del mes, comparados con el mes anterior. - Turnos y ocupación de la agenda. - Ausentismo (turnos a los que no vinieron). - Días y horarios más pedidos. - Clientes nuevos vs. recurrentes, y clientes que dejaron de venir. - Deudores y plata recuperada (negocios con cuotas)." (cuotas no existen todavía: deudores queda fuera).
- **S3** — Alertas (README): "Por WhatsApp, cada una activable o desactivable: - **En el momento**: seña recibida, turno cancelado, cuotas vencidas. - **Resumen diario**: los turnos del día. - **Resumen semanal**: ingresos, ausentismo y una recomendación. - **Algo anda mal**: WhatsApp desconectado, pagos rechazados."
- **S4** — Bot (README): "Manda recordatorios y pide confirmar asistencia." Configuración: `"recordatorios": ["dia_anterior"]`. Costo (PLAN): "Los recordatorios usan plantillas pagas por mensaje, así que su costo tiene que entrar en el precio de la suscripción."
- **S5** — IA (README): "La IA además **interpreta** los números: *\"Este mes faltaron 9 personas ($63.000 perdidos). ¿Querés subir la seña?\"*."
- **S6** — Canal de alertas: "WhatsApp del negocio a su celular (Recomendado)" — "El mismo número del negocio le escribe al celular personal del dueño (lo carga y lo confirma en el panel). No hace falta otro número; son plantillas de utilidad."
- **S7** — Alertas de esta fase (todas apagables): "Seña recibida y turno cancelado (Recomendado)" — "Las dos que pide el PLAN, en el momento."; "Resumen diario con los turnos del día (Recomendado)" — "A primera hora, configurable."; "Algo anda mal (Recomendado)" — "WhatsApp desconectado, Mercado Pago desconectado, reembolso que no se pudo hacer."; "Resumen semanal con recomendación de la IA" — "Ingresos, ausentismo y una sugerencia; usa DeepSeek."
- **S8** — Recordatorio: "Con botones Confirmo / Cancelar (Recomendado)" — "Se manda el día anterior (hora configurable, 10:00 por defecto). \"Cancelar\" cancela con la regla de seña; si no contesta, el turno sigue."
- **S9** — Ausentismo: "Lo marca el negocio; si no, cuenta como vino (Recomendado)" — "El panel muestra los turnos pasados con \"¿Vino?\"; a las 48 h sin marcar se dan por completados."
- **S10** — Aislamiento (heredado): "Los datos de cada negocio están aislados (arquitectura **multi-tenant**)."

Decisiones técnicas del agente: las métricas se calculan con funciones puras sobre datos leídos bajo RLS (sin vistas materializadas por ahora); el celular del dueño se confirma con un código enviado por el WhatsApp del negocio; la recomendación semanal solo usa los números calculados (la IA no inventa cifras) y respeta la regla de marca blanca; el "modo discreto" para rubros de salud queda para más adelante.

## Tasks

| ID | Specs | Tarea | Ruta | Commit |
|---|---|---|---|---|
| T1 | S2, S8, S9 | `packages/core`: métricas puras (ingresos mes vs. anterior, turnos y ocupación, ausentismo, días/horarios más pedidos, clientes nuevos/recurrentes/que dejaron de venir), preferencias de alertas (Zod), reglas del recordatorio (día anterior, hora local, ventana/plantilla) y del autocompletado a las 48 h | worker | — |
| T2 | S3, S6–S10 | `packages/db`: preferencias de alertas y celular del dueño verificado, registro de recordatorios y alertas enviados (una vez), lecturas para métricas bajo RLS, marcar "¿Vino?" y autocompletado | worker + verify (Risk: items 1 y 2) | — |
| T3 | S5, S7 | `packages/ai`: resumen semanal con recomendación en rioplatense, solo con los números dados, con evals | worker | — |
| T4 | S1, S3, S4, S6–S9 | `apps/worker`: recordatorio del día anterior con botones y manejo de la respuesta (cancelar con la regla de seña), alertas en el momento, resumen diario y semanal, "algo anda mal", autocompletado | worker + verify (Risk: items 1, 2 y 4) | — |
| T5 | S1, S2, S6, S7, S9 | `apps/web`: `/panel/estadisticas`, turnos pasados con "¿Vino?", `/panel/alertas` (preferencias, horario, verificar celular) | worker + verify (Risk: item 2) | — |

No objetivos: cuotas y deudores, recuperar clientes que dejaron de venir (mensajes), modo discreto de salud, vista general multi-negocio.

## Log

- **L1** — Pedido: "Fase 6: panel con números, alertas y recordatorios (Recomendado)" (tras cerrar la Fase 5 con #21, 1bad3e3).
- **L2** — Respuestas: canal "WhatsApp del negocio a su celular (Recomendado)"; alertas "Seña recibida y turno cancelado (Recomendado)", "Resumen diario con los turnos del día (Recomendado)", "Algo anda mal (Recomendado)", "Resumen semanal con recomendación de la IA"; recordatorio "Con botones Confirmo / Cancelar (Recomendado)"; ausentismo "Lo marca el negocio; si no, cuenta como vino (Recomendado)".
