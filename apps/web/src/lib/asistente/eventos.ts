import type { Cambio, ConfigNegocio } from "@turnia/core";

/** Eventos del stream NDJSON de `POST /api/asistente` (una línea JSON por evento). */
export type EventoAsistente =
  | { t: "texto"; d: string }
  | {
      t: "fin";
      texto: string;
      cambios: Cambio[];
      /** Versión de la config sobre la que se armó la propuesta. */
      version: string;
      propuesta?: ConfigNegocio;
      resumen?: string;
      errores?: string[];
    }
  | { t: "error"; mensaje: string };

export const MENSAJE_ASISTENTE_NO_DISPONIBLE =
  "El asistente no está disponible en este momento. Probá de nuevo en un rato.";

export function serializarEvento(e: EventoAsistente): string {
  return `${JSON.stringify(e)}\n`;
}

/** Lee una línea del stream; `null` si no es un evento conocido (se ignora). */
export function parsearEvento(linea: string): EventoAsistente | null {
  let v: unknown;
  try {
    v = JSON.parse(linea);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const e = v as Record<string, unknown>;
  if (e.t === "texto" && typeof e.d === "string") return { t: "texto", d: e.d };
  if (e.t === "error" && typeof e.mensaje === "string") return { t: "error", mensaje: e.mensaje };
  if (
    e.t === "fin" &&
    typeof e.texto === "string" &&
    typeof e.version === "string" &&
    Array.isArray(e.cambios)
  ) {
    return e as unknown as EventoAsistente;
  }
  return null;
}
