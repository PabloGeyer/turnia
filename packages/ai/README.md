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
