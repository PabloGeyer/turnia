import type { MensajeConversacion } from "../asistente.js";
import { asistenteConfig } from "../asistente.js";
import type { ProveedorLLM } from "../tipos.js";
import { puntuarCaso } from "./puntaje.js";
import type { CasoEval, Ejecucion, ResultadoCaso } from "./tipos.js";

/** Fecha por defecto de los casos: un martes de diciembre de 2026 (para "el 24"). */
export const AHORA_POR_DEFECTO = "2026-12-10T15:00:00-03:00";

/**
 * Reproduce la conversación turno a turno contra el asistente y devuelve la respuesta al último
 * turno. Los turnos intermedios siguen el hilo con lo que contestó el modelo. Nunca lanza: un
 * error del proveedor queda en `excepcion`.
 */
export async function ejecutarCaso(caso: CasoEval, llm: ProveedorLLM): Promise<Ejecucion> {
  const ahora = new Date(caso.ahora ?? AHORA_POR_DEFECTO);
  const mensajes: MensajeConversacion[] = [];
  let ultimo: Ejecucion = { texto: "" };
  try {
    for (const turno of caso.turnos) {
      mensajes.push({ rol: "usuario", texto: turno });
      const r = await asistenteConfig({
        llm,
        mensajes: [...mensajes],
        configActual: caso.configInicial,
        ahora,
      });
      ultimo = {
        texto: r.texto,
        ...(r.propuesta ? { propuesta: r.propuesta } : {}),
        ...(r.error ? { error: r.error } : {}),
      };
      mensajes.push({ rol: "asistente", texto: r.texto });
    }
  } catch (e) {
    return { texto: "", excepcion: e instanceof Error ? e.message : String(e) };
  }
  return ultimo;
}

/** Corre todos los casos en orden (uno por vez) y los puntúa. */
export async function ejecutarTodos(
  casos: readonly CasoEval[],
  proveedorPara: (caso: CasoEval) => ProveedorLLM,
  alTerminar?: (resultado: ResultadoCaso) => void,
): Promise<ResultadoCaso[]> {
  const resultados: ResultadoCaso[] = [];
  for (const caso of casos) {
    const r = puntuarCaso(caso, await ejecutarCaso(caso, proveedorPara(caso)));
    resultados.push(r);
    alTerminar?.(r);
  }
  return resultados;
}
