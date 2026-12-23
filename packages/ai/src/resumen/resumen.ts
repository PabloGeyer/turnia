/**
 * Resumen semanal para el dueño (Fase 6, S5, S7): un mensaje corto de WhatsApp en rioplatense con las
 * cifras clave y UNA recomendación. El modelo solo redacta: toda cifra tiene que salir de las métricas
 * (`numerosInventados`), no puede haber links (mismo guardia que el bot) y el mensaje no pasa de 600
 * caracteres. Si algo falla se le pide UNA reescritura; si vuelve a fallar —o no hay modelo real, o el
 * proveedor se cae— se manda la plantilla armada por código. Nunca se manda una cifra inventada.
 *
 * Acá el asistente de Turnia le habla al dueño, así que mencionar a Turnia es válido (no se filtra la marca).
 */
import { enlacesNoVerificados } from "../bot/proteccion.js";
import { TEXTO_MODO_FALSO } from "../falsos.js";
import type { MensajeLLM, ProveedorLLM } from "../tipos.js";
import { numerosInventados } from "./numeros.js";
import { MAX_CARACTERES_RESUMEN, nombreSeguro, plantillaResumen } from "./plantilla.js";
import { PEDIDO_REESCRITURA, PROMPT_RESUMEN } from "./prompt.js";
import type { EntradaResumen, MotivoPlantilla, ResultadoResumen } from "./tipos.js";

export { MAX_CARACTERES_RESUMEN };

export type ProblemaResumen = Extract<
  MotivoPlantilla,
  "numeros_inventados" | "enlace" | "largo" | "vacio" | "sin_recomendacion"
>;

const RECOMENDACION_RE =
  /\?|\b(?:recomiendo|sugiero|te conviene|convendr[ií]a|prob[aá]|podr[ií]as|deber[ií]as|sub[ií]|arm[aá]|activ[aá]|revis[aá])\b/iu;

/** Verificaciones determinísticas del texto del modelo; vacío = se puede mandar. */
export function problemasDelResumen(texto: string, entrada: EntradaResumen): ProblemaResumen[] {
  const t = texto.trim();
  if (t === "") return ["vacio"];
  const problemas: ProblemaResumen[] = [];
  if (numerosInventados(t, entrada, [nombreSeguro(entrada.negocio.nombre)]).length > 0) {
    problemas.push("numeros_inventados");
  }
  if (enlacesNoVerificados(t).length > 0) problemas.push("enlace");
  if (t.length > MAX_CARACTERES_RESUMEN) problemas.push("largo");
  if (!RECOMENDACION_RE.test(t)) problemas.push("sin_recomendacion");
  return problemas;
}

export interface OpcionesResumen extends EntradaResumen {
  /** Sin modelo (o en modo falso) se usa la plantilla. */
  llm?: ProveedorLLM | undefined;
  signal?: AbortSignal;
}

/** Los datos viajan como un mensaje JSON, nunca dentro del prompt de sistema. */
function mensajeDatos(e: EntradaResumen): MensajeLLM {
  return {
    rol: "usuario",
    texto: JSON.stringify({
      tipo: "DATOS_RESUMEN_SEMANAL",
      negocio: e.negocio.nombre,
      periodo: e.periodo,
      metricas: e.metricas,
      config: e.config,
    }),
  };
}

function plantilla(
  e: EntradaResumen,
  motivo: MotivoPlantilla,
  reescrituras: 0 | 1,
): ResultadoResumen {
  return { texto: plantillaResumen(e), origen: "plantilla", reescrituras, motivo };
}

export async function resumenSemanal(opciones: OpcionesResumen): Promise<ResultadoResumen> {
  const { llm, signal, ...entrada } = opciones;
  if (!llm) return plantilla(entrada, "sin_modelo", 0);

  const mensajes: MensajeLLM[] = [mensajeDatos(entrada)];
  const pedir = async (): Promise<string> =>
    (await llm.generar({ sistema: PROMPT_RESUMEN, mensajes, ...(signal ? { signal } : {}) })).texto;

  let texto: string;
  try {
    texto = (await pedir()).trim();
  } catch {
    return plantilla(entrada, "error_modelo", 0);
  }
  if (llm.modo === "falso" && texto === TEXTO_MODO_FALSO)
    return plantilla(entrada, "modo_falso", 0);

  const primero = problemasDelResumen(texto, entrada);
  if (primero.length === 0) return { texto, origen: "ia", reescrituras: 0 };

  const pedido = primero.map((p) => PEDIDO_REESCRITURA[p]).join(" ");
  mensajes.push({ rol: "asistente", texto }, { rol: "usuario", texto: pedido });
  try {
    texto = (await pedir()).trim();
  } catch {
    return plantilla(entrada, "error_modelo", 1);
  }
  const segundo = problemasDelResumen(texto, entrada);
  if (segundo.length === 0) return { texto, origen: "ia", reescrituras: 1 };
  return plantilla(entrada, segundo[0] ?? primero[0] ?? "vacio", 1);
}
