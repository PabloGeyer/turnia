# Fase 2 — Motor de turnos (sin IA)

Motor de reglas fijas: servicios, profesionales, horarios, feriados, disponibilidad, reserva, reprogramación, cancelación y seña. Sin UI de configuración (Fase 3, asistente) ni cobro real (Fase 4, Mercado Pago).
Plan general: `docs/PLAN.md`. Fase anterior: `odd/tasks/fase-1-fundaciones.md`.

## Specs

- **S1** — Alcance (PLAN): "Servicios, profesionales, horarios, feriados, cálculo de disponibilidad, reserva, cancelación y reglas de seña. Es la parte más testeada del sistema. La doble reserva se evita con un exclusion constraint en Postgres."
- **S2** — Reglas fijas (README): "Los agentes **entienden y conversan** con IA, pero **ejecutan** a través de motores con reglas fijas. El bot solo puede ofrecer horarios libres, cobrar los precios configurados y aplicar las reglas de seña del negocio. No puede inventar descuentos ni turnos". El bot: "Da, reprograma y cancela turnos."
- **S3** — Configuración de referencia (README): `"servicios": [{ "nombre": "Corte", "duracion_min": 30, "precio": 7000 }, …]`, `"sena": { "monto": 3000, "reembolsable_hasta_horas": 24 }`, `"horarios": { "dias": ["mar", "mie", "jue", "vie", "sab"], "desde": "10:00", "hasta": "20:00" }`, `"profesionales": 2`.
- **S4** — Profesional: "Elige uno o \"me da igual\" (Recomendado)" — "Con \"me da igual\" se ofrece cualquier horario libre y se asigna el profesional disponible."
- **S5** — Horarios: "Del negocio + propios por profesional (Recomendado)" — "Franjas partidas (ej. 10–13 y 16–20) por día; cada profesional puede tener los suyos y sus francos."
- **S6** — Grilla: "Cada 15 minutos (Recomendado)" — "Ej. 10:00, 10:15, 10:30… aprovecha mejor la agenda con servicios de distinta duración."
- **S7** — Servicios por profesional: "Cada profesional tiene sus servicios (Recomendado)" — "Mismo precio y duración para todos; solo cambia quién lo hace."
- **S8** — Anticipación: "Configurable; por defecto 1 h a 30 días (Recomendado)" — "Cada negocio ajusta el mínimo (ej. 2 h antes) y el máximo (ej. 60 días)."
- **S9** — Feriados: "Feriados nacionales + bloqueos (Recomendado)" — "Por defecto no se atiende en feriados nacionales (configurable); el negocio puede bloquear días o franjas (vacaciones, trámites)."
- **S13** — Puentes: "Sí atiende; cierra solo si lo elige (Recomendado)" — "Los puentes no bloquean turnos salvo que el negocio los marque como cerrados. Los feriados nacionales siguen cerrados por defecto."
- **S10** — Seña: "Global, con excepción por servicio (Recomendado)" — "Monto fijo o porcentaje para todo el negocio; un servicio puede tener otra seña o ninguna."
- **S11** — Margen: "Opcional por servicio, 0 por defecto (Recomendado)" — "Ej. coloración con 10 min extra después; corte sin margen."
- **S12** — Aislamiento (README, heredado de la Fase 1): "Los datos de cada negocio están aislados (arquitectura **multi-tenant**)." Toda tabla nueva cuelga de `negocio_id` con RLS.

Decisiones técnicas del agente (no de producto): cada negocio tiene zona horaria (por defecto `America/Argentina/Buenos_Aires`); los instantes se guardan en UTC (`timestamptz`) y las franjas en hora local del negocio; montos en pesos enteros.

## Tasks

| ID | Specs | Tarea | Ruta | Commit |
|---|---|---|---|---|
| T1 | S1, S4–S6, S8, S9, S11 | `packages/core/turnos`: cálculo puro de disponibilidad (franjas del negocio y del profesional, francos, bloqueos, feriados, grilla de 15 min, anticipación mín./máx., margen, turnos ocupados, zona horaria con DST) y elección de profesional para "me da igual" | worker (paralelo con T2) | 8af22eb |
| T2 | S1, S3, S5, S7–S12 | `packages/db`: tablas `servicio`, `profesional`, `profesional_servicio`, `franja_horaria`, `bloqueo`, `feriado`, config de turnos del negocio y `turno` con exclusion constraint (`btree_gist`, rango con margen por profesional, solo turnos activos); RLS en todas | worker (paralelo con T1) + verify (Risk: items 2 y 4) | 88e73f6 (#12) |
| T3 | S9 | Feriados nacionales de Argentina (2026–2027) como datos versionados y carga en `feriado` | inline | c1cee05 |
| T4 | S10, S3 | `packages/core`: reglas de seña (fija o %, global con excepción o ninguna por servicio) y reembolso según `reembolsable_hasta_horas` | worker (context backstop) | 3828d77 |
| T5 | S1, S2, S4, S10, S13 | Reservar, reprogramar y cancelar: transacción que revalida disponibilidad, asigna profesional, guarda precio y seña como snapshot, y traduce el conflicto del exclusion constraint a un error de dominio; tests de concurrencia | worker + verify (Risk: item 4) | — |

No objetivos de esta fase: UI de configuración, cobro real de la seña, recordatorios, bot.

## Log

- **L1** — Pedido: "Arrancar Fase 2: motor de turnos (Recomendado)" (tras cerrar la Fase 1 con #10 mergeado, d500e92).
- **L2** — Respuestas de producto: profesional "Elige uno o \"me da igual\" (Recomendado)"; horarios "Del negocio + propios por profesional (Recomendado)"; grilla "Cada 15 minutos (Recomendado)"; servicios "Cada profesional tiene sus servicios (Recomendado)"; anticipación "Configurable; por defecto 1 h a 30 días (Recomendado)"; feriados "Feriados nacionales + bloqueos (Recomendado)"; seña "Global, con excepción por servicio (Recomendado)"; margen "Opcional por servicio, 0 por defecto (Recomendado)".
- **L3** — T1 (8af22eb): motor puro de disponibilidad en `packages/core/src/turnos`; "me da igual" asigna al profesional libre con menos minutos reservados ese día, desempate por id; en el fin del horario de verano la hora repetida se ofrece una sola vez; consultas de hasta 366 días. T4 (3828d77): seña fija (tope en el precio) o porcentaje entero 1–100 con redondeo al peso (mitad hacia arriba), excepción por servicio; reembolsable si se cancela con al menos N horas (exactamente N cuenta). Core 74/74 sin caché.
- **L4** — PR #11 (T1 + T4) publicado con "Push + PR del core ahora (Recomendado)", CI verde (run 50539410125), mergeado por el usuario. T2 (88e73f6): 8 tablas, exclusion constraint `turno_sin_doble_reserva`, FKs compuestas por negocio, RLS ENABLE+FORCE; 59 tests nuevos (RED por tablas inexistentes); bug encontrado y corregido: CHECKs de seña aceptaban `NULL` con tipo fija/porcentaje. Verificador independiente: S1, S3, S5, S7–S12 **MET** (sin cruces entre negocios en 7 tablas; UPDATEs no esquivan la constraint; 12 inserciones concurrentes → 1 fila, perdedoras con `23P01` o `40P01`). Advisories para T5: la base no ata `fin`/`ocupado_hasta` a duración y margen del servicio ni a `profesional_servicio`, staff puede editar los snapshots de precio/seña, `zona_horaria` sin validar. Publicado con "Push + PR ahora (Recomendado)" como #12.
- **L5** — T3 (c1cee05, rama `feat/fase-2-feriados` apilada sobre #12): migración `0009` con los feriados de 2026 (17 nacionales, 3 puentes) y 2027 (16 nacionales, **provisorio**: sin puentes ni traslados decretados), generada desde https://api.argentinadatos.com/v1/feriados/{año}; RED/GREEN con test de integración; db 102/102. Pregunta de producto sobre puentes: "Sí atiende; cierra solo si lo elige (Recomendado)" → S13. CI de #12 verde tras resolver el conflicto del documento con `main` (run 50540982515).
