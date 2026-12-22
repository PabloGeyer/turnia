import { crearProveedorFalso } from "../../falsos.js";
import { resumenSemanal } from "../../resumen/resumen.js";
import type { ProveedorLLM } from "../../tipos.js";
import { puntuarCasoResumen } from "./puntaje.js";
import type { CasoResumen, EjecucionResumen, ResultadoCasoResumen } from "./tipos.js";

/** Modelo falso con el guion del caso: el smoke de CI (no mide ningún modelo). */
export function proveedorGuionadoResumen(caso: CasoResumen) {
  return crearProveedorFalso(caso.guion);
}

/** Genera el resumen del caso. Nunca lanza. */
export async function ejecutarCasoResumen(
  caso: CasoResumen,
  llm: ProveedorLLM,
): Promise<EjecucionResumen> {
  try {
    return { resultado: await resumenSemanal({ llm, ...caso.entrada }) };
  } catch (e) {
    return { excepcion: e instanceof Error ? e.message : String(e) };
  }
}

export async function ejecutarTodosResumen(
  casos: readonly CasoResumen[],
  proveedorPara: (caso: CasoResumen) => ProveedorLLM,
  alTerminar?: (resultado: ResultadoCasoResumen) => void,
): Promise<ResultadoCasoResumen[]> {
  const resultados: ResultadoCasoResumen[] = [];
  for (const caso of casos) {
    const r = puntuarCasoResumen(caso, await ejecutarCasoResumen(caso, proveedorPara(caso)));
    resultados.push(r);
    alTerminar?.(r);
  }
  return resultados;
}
