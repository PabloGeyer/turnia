# Fase 3 — Asistente de configuración (web)

El comerciante configura y edita su negocio charlando (texto o audio) con el Asistente de Turnia; la IA solo propone, Zod valida, el comerciante ve un diff y confirma, y recién ahí se aplica sobre el motor de la Fase 2.
Plan general: `docs/PLAN.md`. Fase anterior: `odd/tasks/fase-2-motor-turnos.md`.

## Specs

- **S1** — Alcance (PLAN): "Chat con texto y audio. El asistente produce la configuración JSON, que se valida con Zod, se muestra como diff y se aplica solo con confirmación del comerciante. Incluye un set de evals con conversaciones reales para medir si DeepSeek alcanza."
- **S2** — Idea (README): "El comerciante no completa formularios ni aprende a usar un sistema: **le cuenta a un asistente de IA cómo trabaja su negocio**, escribiendo o con audios. El asistente le hace las preguntas que faltan, arma la configuración".
- **S3** — Ejemplos (README): "**Configura el negocio charlando**: \"tengo una peluquería, somos dos, trabajamos de martes a sábado…\"" y "**Hace cambios**: \"subí todo un 10%\", \"agregá el servicio de alisado, 2 h, $35.000\"."
- **S4** — Stack (PLAN): "IA (agentes) | DeepSeek, detrás de una capa de abstracción de proveedor"; "Audio (speech-to-text) | Whisper vía Groq (DeepSeek no transcribe)"; "IA | Vercel AI SDK (DeepSeek como proveedor compatible con OpenAI)"; "Validación | Zod: un mismo esquema para la configuración de la IA, las tools de los agentes y la API".
- **S5** — Seguridad (PLAN): "Validar con Zod toda entrada externa: formularios, API, webhooks y salidas de la IA." y "Las tools de los agentes de IA validan permisos y negocio; el modelo nunca accede directo a la base."
- **S6** — API keys: "Todavía no: armá todo con un modelo falso (Recomendado)" — "Tests con un proveedor simulado; cuando tengas las keys conectamos DeepSeek y Groq y corremos los evals reales."
- **S7** — Alcance de esta fase: "Configurar desde cero + editar (Recomendado)" — "Servicios, profesionales, horarios, seña, anticipación y bloqueos: \"agregá alisado, 2 h, $35.000\", \"cerrá el 24\". Números y sugerencias quedan para la Fase 6."
- **S8** — Audio: "Sí, grabar desde el navegador (Recomendado)" — "Botón de micrófono en el chat; el audio se transcribe y se procesa como texto. Se muestra la transcripción."
- **S9** — Evals: "Escritas por nosotros, en rioplatense (Recomendado)" — "~20 conversaciones de barberías con la config esperada; se reemplazan por reales cuando haya pilotos."

Decisiones técnicas del agente: la conversación vive en el navegador durante la sesión (sin persistir mensajes en esta fase); solo el dueño (`owner`) puede aplicar cambios; aplicar usa control de versión optimista (si la config cambió desde que se propuso, se rechaza y se vuelve a proponer).

## Tasks

| ID | Specs | Tarea | Ruta | Commit |
|---|---|---|---|---|
| T1 | S1, S4, S5, S7 | `packages/core`: esquema Zod `ConfigNegocio` (servicios, profesionales y sus servicios, franjas, francos, seña, anticipación, feriados, bloqueos) y `diffConfig` (lista de cambios legible en español) | worker; Risk: item 5 (dependencia `zod`) | da015b5, d4cdc76 |
| T2 | S1, S5, S7 | `packages/db`: `leerConfig` y `aplicarConfig` (transacción, solo owner, versión optimista, valida con el esquema de T1) | worker + verify (Risk: items 1, 2 y 3) | b29cb86, 6b38970 |
| T3 | S4, S5, S6 | `packages/ai`: abstracción de proveedor LLM y STT (DeepSeek vía AI SDK, Whisper vía Groq, proveedor falso), asistente con prompt rioplatense y tool `proponerCambios` validada con Zod | worker; Risk: item 5 (dependencias de IA) | fd75017, 199f524 |
| T4 | S1–S3, S7 | `apps/web`: `/panel/asistente` con chat en streaming, propuesta como diff y botón "Aplicar" que confirma | worker + verify (Risk: item 2) | c473598, 27c4e4f |
| T5 | S8 | Audio: grabación en el navegador, transcripción en servidor (límites de tamaño y formato), muestra la transcripción | worker | f1b5a41 |
| T6 | S1, S9 | Evals: ~20 conversaciones rioplatenses con la config esperada; runner que usa el proveedor real si hay key (y lo dice si no) y un smoke con el proveedor falso en CI | worker | ad6aaaf → 7a39fb8 (#16) |

No objetivos: números y sugerencias (Fase 6), asistente por WhatsApp, persistir conversaciones.

## Log

- **L1** — Pedido: "hace lo que me recomiendas" (recomendación: seguir con la Fase 3 tras cerrar la Fase 2 con #14, 1abf792).
- **L2** — Respuestas: keys "Todavía no: armá todo con un modelo falso (Recomendado)"; alcance "Configurar desde cero + editar (Recomendado)"; audio "Sí, grabar desde el navegador (Recomendado)"; evals "Escritas por nosotros, en rioplatense (Recomendado)".
- **L3** — T1 (da015b5): `ConfigNegocioSchema` (Zod 4.6.7, campos desconocidos rechazados, mensajes en español), `diffConfig`, `configVacia`. T3 (fd75017, worktree aparte): proveedores DeepSeek (AI SDK `ai` 7.1.5 + `@ai-sdk/openai-compatible` 3.0.105), Groq Whisper por `fetch`, falsos; `crearProveedoresDesdeEnv` informa `modo: "falso"` sin keys; asistente con `proponerCambios` validada con Zod y hasta 2 reparaciones; config y fecha como datos separados del prompt. Sin RED honesto en T3: se sustituyó por una mutación temporal que hizo fallar 4 tests. 199f524: `permissions: ai: skills: false` (pnpm 12 marcaba "skills" pendientes). T2 (b29cb86): `leerConfig`/`aplicarConfig` (versión = SHA-256 de la config canónica, lock por negocio, solo owner, entidades con turnos se desactivan), migración 0011 (`clave`, `dias_franco`, `horarios_propios`), `cargarDatos` de reservas usa francos y horarios propios.
- **L4** — Verificador de T2 + dependencias: items 2, 3 (diferencial contra `main` idéntico byte a byte) y 5 **MET**; **bloqueante B1**: 0011 no rellenaba `horarios_propios`, y un "Aplicar" no relacionado borraba en silencio los horarios propios de profesionales existentes. El verificador volvió a romper los shims de `node_modules/.bin` del checkout principal (reparados con `pnpm install --force`). Corrección 6b38970 con RED (backfill dentro de la ventana NO FORCE, también sobre `franja_horaria`; slugs con más diacríticos; ids inválidos → `sin_acceso`; tests permanentes de migración con rol no dueño, matriz entre negocios y atomicidad). d4cdc76: límites superiores del esquema (montos, tiempos, textos, cantidades, sin caracteres de control) con RED 19/20. T3 integrada con merge e906528; 15/15 (core 125, db 192, ai 28, web 36, worker 23).
- **L5** — #15 (T1–T3) publicado con "PR de T1–T3 ahora + T4 en rama aparte (Recomendado)", CI verde (run 50670375471), mergeado (30be81a). T6 (ad6aaaf, worktree aparte): 23 conversaciones rioplatenses, puntaje por caso, runner que sin `DEEPSEEK_API_KEY` dice que no corrió, smoke en CI; publicado con "Sí, PR de T6 ahora (Recomendado)" como #16, CI verde (run 50701301254), mergeado (7a39fb8). Tasa real de DeepSeek: sin medir (sin key).
- **L6** — T4 (c473598): `/panel/asistente`, `/api/asistente` (NDJSON), diff con "Aplicar cambios"/"Descartar", aplicar re-valida en el servidor y toma negocio y rol de la sesión. Verificador independiente: S1–S3, S5–S7 **MET**, B1 de T2 re-confirmado; hallazgos: sin rate limit (medio), cuerpo leído entero y consulta antes de validar (bajo), origen contra `Host`/`X-Forwarded-Host` (advisory), mensajes de Zod en inglés (bajo). Corrección 27c4e4f con RED: limitador por usuario (10/min, Redis con respaldo en memoria), cuerpo con tope en streaming, validación antes de la base, origen exacto contra `BETTER_AUTH_URL`/`BETTER_AUTH_TRUSTED_ORIGINS`, Zod en español. T5 (f1b5a41): micrófono con `MediaRecorder` (2 min), `POST /api/asistente/audio` con la misma puerta y cupo, allow-list de tipos, 10 MB, la transcripción va al textarea y nunca se envía sola, sin loguear audio ni texto. Re-verificación: los 4 hallazgos corregidos, S5 y S8 **MET** (403/401/405/308 en ambos endpoints con servidor real). Semgrep 0 (corrido por el parent). Sin probar: micrófono en navegador real y limitador contra Redis real.
