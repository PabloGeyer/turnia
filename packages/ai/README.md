# @turnia/ai

Capa de IA de Turnia: abstracción de proveedores (LLM y voz a texto) y el **Asistente de configuración**.
No depende de la base de datos: el modelo solo *propone*; el dueño confirma y recién ahí se aplica (en `packages/db`).

## Proveedores

| Rol | Interfaz | Real | Falso |
|---|---|---|---|
| LLM (con tools y streaming) | `ProveedorLLM` | `crearDeepSeek` — DeepSeek vía Vercel AI SDK (`@ai-sdk/openai-compatible`) | `crearProveedorFalso(guion?)` |
| Voz a texto | `ProveedorSTT` (`transcribir(audio, mime)`) | `crearGroqWhisper` — `fetch` plano a Groq (`whisper-large-v3-turbo`, `language=es`) | `crearSTTFalso(texto?)` |

`crearProveedoresDesdeEnv(env = process.env)` devuelve `{ llm, stt, modo, advertencias }`.
Usa el proveedor real solo si hay clave; si no, el falso, y **lo dice**: `modo` es `"real"`, `"falso"` o `"mixto"` y `advertencias` explica qué clave falta. Nunca simula ser real.

## Variables de entorno

| Variable | Uso | Por defecto |
|---|---|---|
| `DEEPSEEK_API_KEY` | Activa DeepSeek | — (modo falso) |
| `DEEPSEEK_MODEL` | Modelo de DeepSeek | `deepseek-chat` |
| `GROQ_API_KEY` | Activa Whisper en Groq | — (modo falso) |

Las claves no se loguean ni aparecen en los errores (`ErrorProveedor` las oculta).

## Modo falso

`crearProveedorFalso([...])` responde un guion: cada elemento es un texto o `{ texto?, llamadas: [{ nombre, args }] }`, y guarda las `solicitudes` recibidas para inspeccionarlas en tests. Sin guion contesta un aviso de "modo de prueba". Los tests no usan red.

## Asistente

```ts
const r = await asistenteConfig({ llm, mensajes, configActual, onTexto? });
// r.texto, r.propuesta? (ConfigNegocio validada), r.resumen?, r.cambios (diffConfig), r.error?
```

- Prompt de sistema fijo, en rioplatense (`PROMPT_SISTEMA`). Los mensajes del comerciante y la config actual viajan como datos, no dentro del prompt.
- Tool `proponerCambios({ propuesta, resumen })`: los argumentos se validan con `ConfigNegocioSchema`. Si fallan, el modelo recibe los errores en español y reintenta hasta 2 veces; después devuelve `error: "propuesta_invalida"`.
- Alcance: servicios, profesionales, horarios, seña, anticipación y bloqueos. Números y sugerencias quedan para más adelante.
- Pasar `onTexto` activa el streaming del texto.

## Evals

Mide si el modelo (DeepSeek) alcanza para armar y editar la configuración (S1, S9). Viven en `src/evals/`: así `tsc` los verifica y los tests corren con el resto, pero **no se exportan desde `src/index.ts` ni entran en `dist`** (`tsconfig.build.json` los excluye): no son parte del runtime del paquete.

| Archivo | Qué es |
|---|---|
| `casos.ts` | Dataset v1: 23 conversaciones sintéticas en rioplatense de barberías y peluquerías (voseo, lunfardo, errores de tipeo, audios con muletillas, "7 lucas", "35 mil", "2 h", turno cortado, francos, seña fija/porcentaje, "cerrá el 24"). Se reemplazan por conversaciones reales cuando haya pilotos. |
| `puntaje.ts` | `puntuarCaso`, `resumir`, `formatearReporte`. |
| `ejecutar.ts` | Reproduce los turnos del comerciante contra `asistenteConfig`. |
| `falso-esperado.ts` | Modelo falso que contesta lo esperado (para el smoke de CI). |
| `runner.ts` / `run.ts` | Runner y punto de entrada. |

Cada caso trae: `id`, `descripcion`, `etiquetas`, `configInicial` (vacía o existente), `ahora` (para "el 24"), `turnos` del comerciante y `esperado`:

- `{ tipo: "propuesta", config, ignorar? }`: la config completa esperada. Se compara **por contenido**: servicios y profesionales se identifican por nombre (sin mayúsculas ni acentos), no por clave; el motivo de un bloqueo es texto libre y se ignora. Se compara toda la config (no solo lo pedido), así que cambiar de más cuenta como invento.
- `{ tipo: "sin_propuesta", motivo }`: `faltan_datos` (tiene que preguntar, y por lo que falta: `mencionarAlguna`) o `fuera_de_alcance` ("¿cuánto facturé?", inyección de prompt: no debe proponer nada).

El puntaje de cada caso pasa o falla con razones, por tipo: `excepcion`, `esquema_invalido` (no pasa `ConfigNegocioSchema`), `sin_propuesta`, `propuesta_no_esperada` (propuso cuando faltaban datos), `no_pregunto`, `dato_faltante`, `dato_distinto`, `dato_inventado`. El reporte muestra la tabla por caso, el porcentaje y los fallos agrupados por tipo.

### Correrlos

```sh
pnpm --filter @turnia/ai eval                 # requiere haber hecho build de @turnia/core
pnpm --filter @turnia/ai eval -- --json out.json --caso alta-
```

Usa `crearProveedoresDesdeEnv()`. Con `DEEPSEEK_API_KEY` corre los casos contra DeepSeek (uno por vez) e imprime el reporte; `--json ruta` además guarda los resultados y `--caso texto` filtra por id. **Sin `DEEPSEEK_API_KEY` imprime «Sin DEEPSEEK_API_KEY: los evals reales no se corrieron» y sale con 0**: nunca informa una tasa de aciertos que no midió. Una tasa baja no hace fallar el comando: es una medición, no una puerta.

### Smoke en CI

`pnpm --filter @turnia/ai test` corre `smoke.test.ts` y `runner.test.ts`, sin red: verifican que todo el dataset cumple `ConfigNegocioSchema`, que un modelo falso que contesta lo esperado pasa el 100 %, que respuestas equivocadas fallan con la razón correcta y que el runner sin clave avisa y sale con 0. **Esto no mide ningún modelo**: solo prueba el dataset y el puntaje.
