import type { TOOLS_BOT } from "@turnia/core";
import type { z } from "zod";

/** Una llamada a una tool del motor con argumentos YA validados por el esquema de `TOOLS_BOT`. */
export type LlamadaToolValidada = {
  [N in keyof typeof TOOLS_BOT]: { nombre: N; args: z.output<(typeof TOOLS_BOT)[N]> };
}[keyof typeof TOOLS_BOT];

/**
 * Lo que devuelve el motor. `codigo` es estable y legible por el modelo, que lo redacta con sus
 * palabras: «horario_ocupado», «sin_disponibilidad», «link_pendiente», «turno_no_encontrado», etc.
 */
export interface ResultadoEjecucionTool {
  ok: boolean;
  codigo?: string;
  mensaje?: string;
  datos?: unknown;
}

/**
 * Puerto hacia el motor de turnos. Lo implementa el worker (valida permisos y negocio, nunca el
 * modelo). El bot solo le pasa llamadas validadas; esta interfaz no ve argumentos crudos.
 */
export interface EjecutorTools {
  ejecutar(llamada: LlamadaToolValidada): Promise<ResultadoEjecucionTool>;
}

/** Resumen de un turno futuro del cliente (el worker lo arma desde la base). */
export interface ResumenTurnoCliente {
  id: string;
  servicio: string;
  profesional: string;
  /** Fecha y hora LOCALES del negocio: AAAA-MM-DDTHH:MM. */
  inicio: string;
  estado: string;
}

/** Una llamada ejecutada durante el turno del bot, para trazas y evals. */
export interface LlamadaEjecutada {
  nombre: LlamadaToolValidada["nombre"];
  args: LlamadaToolValidada["args"];
  resultado: ResultadoEjecucionTool;
}

export type ErrorBot =
  | "herramienta_invalida"
  | "max_pasos"
  | "sin_respuesta"
  | "enlace_no_verificado";

/**
 * Link de seña armado por el CÓDIGO a partir del resultado del motor: el modelo nunca lo ve ni lo escribe.
 * El worker lo manda como un mensaje aparte, después de `texto`.
 */
export interface LinkSena {
  url: string;
  /** Pesos enteros. */
  monto: number;
  /** «Para confirmarlo, aboná la seña de $3.000 acá: <link>» (`mensajeLinkSena` de core). */
  mensaje: string;
}

export interface ResultadoBot {
  /** Lo que se le manda al cliente por WhatsApp (nunca contiene links: ver `linkSena`). */
  texto: string;
  /** Link de seña para mandar como mensaje propio, si una tool devolvió uno. */
  linkSena?: LinkSena;
  llamadas: LlamadaEjecutada[];
  /** Presente si el bot derivó la conversación a una persona: el turno terminó. */
  derivado?: { motivo: string };
  /** El texto es un mensaje de fallo seguro; el worker puede decidir derivar. */
  error?: ErrorBot;
  /** Mensajes de validación del último intento fallido (solo con `herramienta_invalida`). */
  errores?: string[];
}
