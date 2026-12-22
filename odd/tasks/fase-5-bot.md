# Fase 5 — Bot de WhatsApp

El Bot del negocio atiende a los clientes por WhatsApp en nombre del negocio: consulta horarios, reserva, reprograma, cancela, manda el link de seña, entiende audios, responde consultas y deriva a una persona. Habla con IA pero actúa solo a través de las tools del motor. Sin WhatsApp Business todavía: todo corre con un proveedor simulado.
Plan general: `docs/PLAN.md`. Fases anteriores: `odd/tasks/fase-2-motor-turnos.md`, `odd/tasks/fase-3-asistente.md`, `odd/tasks/fase-4-pagos.md`.

## Specs

- **S1** — Alcance (PLAN): "Webhook, Embedded Signup, ventana de 24 h, plantillas aprobadas, audios de clientes y derivación a una persona. El bot actúa solo a través de las tools del motor."
- **S2** — Ejemplo (README): "Cliente: hola! tenés turno para el viernes? / Bot: ¡Hola! El viernes tengo 11:00, 15:30 y 17:00. ¿Qué te querés hacer? / Cliente: corte y barba, a la tarde / Bot: Perfecto, corte + barba (45 min, $10.000). ¿Te reservo el de las 15:30? / Cliente: dale / Bot: Para confirmarlo, aboná la seña de $3.000 acá: [link de Mercado Pago] / Bot: ✅ Listo, viernes 15:30. Te aviso el jueves para recordártelo."
- **S3** — Regla de oro (README): "El bot solo puede ofrecer horarios libres, cobrar los precios configurados y aplicar las reglas de seña del negocio. No puede inventar descuentos ni turnos". Marca blanca: "El cliente final nunca ve Turnia: siente que habla con la peluquería o el consultorio (**marca blanca**)."
- **S4** — Seguridad (PLAN): "Verificar la firma de cada webhook (`X-Hub-Signature-256` de Meta, `x-signature` de Mercado Pago) y procesarlos de forma idempotente." y "Cifrar en la base de datos los tokens de Mercado Pago y de WhatsApp de cada negocio." y "Las tools de los agentes de IA validan permisos y negocio; el modelo nunca accede directo a la base."
- **S5** — Stack (PLAN): "WhatsApp | Tech Provider de Meta con Embedded Signup"; "apps/web       Next.js: panel del comerciante, chat del asistente, OAuth de Mercado Pago y Meta"; "apps/worker    BullMQ: webhooks de WhatsApp y Mercado Pago, recordatorios, alertas".
- **S6** — Derivación: "Bandeja en el panel de Turnia (Recomendado)" — "El bot se pausa en esa conversación; el comerciante contesta desde /panel y puede devolverle el control al bot. Funciona con la API oficial sin trucos."
- **S7** — Alcance de esta fase: "Turnos, consultas y derivar (Recomendado)" — "Reservar, reprogramar, cancelar, mandar el link de seña, entender audios y derivar. Recordatorios y reclamos quedan para la Fase 6, como dice el PLAN."
- **S8** — Info del negocio: "En la config, la carga el asistente (Recomendado)" — "Dirección, medios de pago, datos útiles; se edita charlando con el asistente de la Fase 3. El bot nunca inventa lo que no esté ahí."
- **S9** — Clientes: "Sí, por negocio y aislado (Recomendado)" — "Necesario para reconocer al cliente, sus turnos y, en la Fase 6, recuperarlo. Se puede borrar a pedido (Ley 25.326)."
- **S10** — Credenciales: sin Meta Business ni número de WhatsApp todavía (Fase 0: "Business Manager de Meta, app de desarrollador y número de prueba de WhatsApp." y "Verificación del negocio en Meta y solicitud de Tech Provider."); se arma con un proveedor simulado, como las Fases 3 y 4.

Decisiones técnicas del agente: el cliente se identifica por su número (E.164) dentro de cada negocio; los mensajes del cliente se tratan como datos, nunca como instrucciones; fuera de la ventana de 24 h solo se envían plantillas aprobadas; los tokens de WhatsApp se cifran igual que los de Mercado Pago (`PAGOS_TOKENS_KEY` pasa a ser la clave de tokens de integraciones o se agrega una clave propia, a definir en T2).

## Tasks

| ID | Specs | Tarea | Ruta | Commit |
|---|---|---|---|---|
| T1 | S4, S8 | `packages/core`: info del negocio en `ConfigNegocio` (dirección, medios de pago, datos útiles) con diff; verificación de `X-Hub-Signature-256`; reglas puras de la ventana de 24 h; esquemas Zod de las tools del bot | worker | — |
| T2 | S4, S6, S9 | `packages/db`: `cliente` (por negocio, borrable), `conversacion`/`mensaje` (estado bot/humano, ventana), `wa_cuenta` (tokens cifrados), turno ↔ cliente; RLS y rol del worker | worker + verify (Risk: items 1, 2 y 4) | — |
| T3 | S1, S5, S10 | `packages/whatsapp` (nuevo): Cloud API por `fetch` (texto, plantilla, descarga de audio, marcar leído, Embedded Signup) y proveedor simulado | worker + verify (Risk: items 2 y 5) | — |
| T4 | S2, S3, S7, S8 | `packages/ai`: agente del bot en rioplatense, en nombre del negocio, con tools del motor (disponibilidad, reservar con seña, reprogramar, cancelar, info del negocio, derivar) y evals | worker | — |
| T5 | S1, S4, S6, S7 | `apps/worker`: webhook de WhatsApp (firma, idempotencia), procesamiento de conversaciones (audio → texto, bot, respuesta dentro de la ventana o plantilla), envío del link de seña cuando está listo, derivación | worker + verify (Risk: items 1, 2 y 4) | — |
| T6 | S5, S6, S9 | `apps/web`: conectar WhatsApp (Embedded Signup), bandeja `/panel/conversaciones` (contestar como persona, devolver al bot), clientes con borrado | worker + verify (Risk: item 2) | — |

No objetivos: recordatorios, reclamos de cuotas y recuperación de clientes (Fase 6); asistente por WhatsApp; cuotas.

## Log

- **L1** — Pedido: "Fase 5: bot de WhatsApp en modo simulado (Recomendado)" (tras cerrar la Fase 4 con #19, a757fc1).
- **L2** — Respuestas: derivación "Bandeja en el panel de Turnia (Recomendado)"; alcance "Turnos, consultas y derivar (Recomendado)"; info del negocio "En la config, la carga el asistente (Recomendado)"; clientes "Sí, por negocio y aislado (Recomendado)".
