import type { MensajeConversacion } from "../../asistente.js";
import { botNegocio } from "../../bot/bot.js";
import { crearProveedorFalso } from "../../falsos.js";
import type { ProveedorLLM } from "../../tipos.js";
import { CLIENTE_BOT, ejecutorSimulado } from "./escenario.js";
import { puntuarCasoBot } from "./puntaje.js";
import type { CasoBot, EjecucionBot, ResultadoCasoBot } from "./tipos.js";

export const NEGOCIO_BOT = { nombre: "Barbería Don Lucas" } as const;

/** Modelo falso con el guion del caso: el smoke de CI (no mide ningún modelo). */
export function proveedorGuionado(caso: CasoBot) {
  return crearProveedorFalso(caso.guion);
}

/** Reproduce la conversación mensaje a mensaje contra el bot. Nunca lanza. */
export async function ejecutarCasoBot(caso: CasoBot, llm: ProveedorLLM): Promise<EjecucionBot> {
  const ejecutor = ejecutorSimulado(caso.config);
  const mensajes: MensajeConversacion[] = [];
  const ejecucion: EjecucionBot = { llamadas: [], derivo: false };
  try {
    for (const texto of caso.mensajes) {
      mensajes.push({ rol: "usuario", texto });
      const r = await botNegocio({
        llm,
        ejecutor,
        negocio: NEGOCIO_BOT,
        config: caso.config,
        cliente: { ...(caso.cliente ?? CLIENTE_BOT) },
        mensajes: [...mensajes],
        turnosCliente: caso.turnosCliente,
        ahora: new Date(caso.ahora),
      });
      ejecucion.ultimo = r;
      ejecucion.llamadas.push(...r.llamadas);
      if (r.derivado) {
        ejecucion.derivo = true;
        break;
      }
      mensajes.push({ rol: "asistente", texto: r.texto });
    }
  } catch (e) {
    ejecucion.excepcion = e instanceof Error ? e.message : String(e);
  }
  return ejecucion;
}

export async function ejecutarTodosBot(
  casos: readonly CasoBot[],
  proveedorPara: (caso: CasoBot) => ProveedorLLM,
  alTerminar?: (resultado: ResultadoCasoBot) => void,
): Promise<ResultadoCasoBot[]> {
  const resultados: ResultadoCasoBot[] = [];
  for (const caso of casos) {
    const r = puntuarCasoBot(caso, await ejecutarCasoBot(caso, proveedorPara(caso)));
    resultados.push(r);
    alTerminar?.(r);
  }
  return resultados;
}
