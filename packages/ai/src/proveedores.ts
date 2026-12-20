import { crearProveedorFalso, crearSTTFalso } from "./falsos.js";
import { crearDeepSeek } from "./llm-deepseek.js";
import { crearGroqWhisper } from "./stt-groq.js";
import type { ProveedorLLM, ProveedorSTT } from "./tipos.js";

export interface Proveedores {
  llm: ProveedorLLM;
  stt: ProveedorSTT;
  /** "falso" si ninguno es real, "real" si ambos, "mixto" si solo uno. Nunca se disfraza. */
  modo: "real" | "falso" | "mixto";
  /** Avisos en español para mostrar o loguear (nunca incluyen claves). */
  advertencias: string[];
}

export interface OpcionesProveedores {
  fetch?: typeof globalThis.fetch;
}

/** Usa los proveedores reales solo si hay clave; si no, los falsos y lo dice en `modo` y `advertencias`. */
export function crearProveedoresDesdeEnv(
  env: Record<string, string | undefined> = process.env,
  opciones: OpcionesProveedores = {},
): Proveedores {
  const advertencias: string[] = [];
  const deepseek = env.DEEPSEEK_API_KEY?.trim();
  const groq = env.GROQ_API_KEY?.trim();
  const fetchOpt = opciones.fetch ? { fetch: opciones.fetch } : {};

  let llm: ProveedorLLM;
  if (deepseek) {
    const modelo = env.DEEPSEEK_MODEL?.trim();
    llm = crearDeepSeek({ apiKey: deepseek, ...(modelo ? { modelo } : {}), ...fetchOpt });
  } else {
    advertencias.push(
      "DEEPSEEK_API_KEY no está configurada: se usa el modelo falso (modo de prueba).",
    );
    llm = crearProveedorFalso();
  }

  let stt: ProveedorSTT;
  if (groq) {
    stt = crearGroqWhisper({ apiKey: groq, ...fetchOpt });
  } else {
    advertencias.push(
      "GROQ_API_KEY no está configurada: se usa la transcripción falsa (modo de prueba).",
    );
    stt = crearSTTFalso();
  }

  const reales = Number(llm.modo === "real") + Number(stt.modo === "real");
  const modo = reales === 2 ? "real" : reales === 0 ? "falso" : "mixto";
  return { llm, stt, modo, advertencias };
}
