import type {
  EventoLLM,
  LlamadaHerramienta,
  ProveedorLLM,
  ProveedorSTT,
  RespuestaLLM,
  SolicitudLLM,
} from "./tipos.js";

/** Un turno guionado del modelo falso: solo texto, o texto y llamadas a herramientas. */
export type RespuestaFalsa =
  | string
  | { texto?: string; llamadas?: { nombre: string; args: unknown }[] };

export type GuionFalso =
  | RespuestaFalsa[]
  | ((solicitud: SolicitudLLM, turno: number) => RespuestaFalsa);

export interface ProveedorLLMFalso extends ProveedorLLM {
  readonly modo: "falso";
  /** Todas las solicitudes recibidas, para que los tests las inspeccionen. */
  readonly solicitudes: SolicitudLLM[];
}

export const TEXTO_MODO_FALSO =
  "Estoy en modo de prueba: todavía no hay un modelo real conectado, así que no puedo armar tu configuración.";

/** Modelo falso con respuestas guionadas; sin guion responde un aviso de modo de prueba. */
export function crearProveedorFalso(guion?: GuionFalso): ProveedorLLMFalso {
  const solicitudes: SolicitudLLM[] = [];
  let turno = 0;

  const siguiente = (s: SolicitudLLM): RespuestaLLM => {
    solicitudes.push(s);
    const n = turno++;
    let r: RespuestaFalsa;
    if (guion === undefined) r = TEXTO_MODO_FALSO;
    else if (typeof guion === "function") r = guion(s, n);
    else {
      const x = guion[n];
      if (x === undefined) throw new Error(`El guion del modelo falso se agotó (turno ${n + 1})`);
      r = x;
    }
    if (typeof r === "string") return { texto: r, llamadas: [] };
    const llamadas: LlamadaHerramienta[] = (r.llamadas ?? []).map((l, i) => ({
      id: `falso_${n}_${i}`,
      nombre: l.nombre,
      args: l.args,
    }));
    return { texto: r.texto ?? "", llamadas };
  };

  return {
    nombre: "falso",
    modo: "falso",
    solicitudes,
    async generar(s) {
      return siguiente(s);
    },
    async *transmitir(s): AsyncIterable<EventoLLM> {
      const r = siguiente(s);
      for (const delta of r.texto.match(/\S+\s*/g) ?? []) yield { tipo: "texto", delta };
      for (const llamada of r.llamadas) yield { tipo: "llamada", llamada };
    },
  };
}

export interface ProveedorSTTFalso extends ProveedorSTT {
  readonly modo: "falso";
  readonly llamadas: { bytes: number; mime: string }[];
}

/** STT falso: devuelve siempre la transcripción dada. */
export function crearSTTFalso(
  transcripcion = "Transcripción de prueba (modo falso)",
): ProveedorSTTFalso {
  const llamadas: { bytes: number; mime: string }[] = [];
  return {
    nombre: "falso",
    modo: "falso",
    llamadas,
    async transcribir(audio, mime) {
      llamadas.push({ bytes: audio.byteLength, mime });
      return transcripcion;
    },
  };
}
