import {
  asistenteConfig,
  ErrorEntradaAsistente,
  type MensajeConversacion,
  type ProveedorLLM,
} from "@turnia/ai";
import type { ConfigNegocio } from "@turnia/core";
import {
  type EventoAsistente,
  MENSAJE_ASISTENTE_NO_DISPONIBLE,
  serializarEvento,
} from "../../lib/asistente/eventos";
import { validarConversacion } from "../../lib/asistente/limites";

export interface OpcionesTurno {
  llm: ProveedorLLM;
  mensajes: unknown;
  config: ConfigNegocio;
  /** Versión de `config` (de `leerConfig`), que vuelve al cliente junto con la propuesta. */
  version: string;
  signal?: AbortSignal;
}

/**
 * Un turno del Asistente como stream NDJSON (`EventoAsistente`): deltas de texto y un evento final.
 * Cualquier falla (proveedor, red) llega como un único mensaje genérico: nunca claves ni errores crudos.
 */
export function transmitirTurno(opciones: OpcionesTurno): ReadableStream<Uint8Array> {
  const codificador = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controlador) {
      const emitir = (e: EventoAsistente) => {
        try {
          controlador.enqueue(codificador.encode(serializarEvento(e)));
        } catch {
          // El cliente cerró la conexión.
        }
      };
      try {
        const invalida = validarConversacion(opciones.mensajes);
        if (invalida) {
          emitir({ t: "error", mensaje: invalida });
          return;
        }
        const r = await asistenteConfig({
          llm: opciones.llm,
          mensajes: opciones.mensajes as MensajeConversacion[],
          configActual: opciones.config,
          onTexto: (d) => emitir({ t: "texto", d }),
          ...(opciones.signal ? { signal: opciones.signal } : {}),
        });
        emitir({
          t: "fin",
          texto: r.texto,
          cambios: r.cambios,
          version: opciones.version,
          ...(r.propuesta ? { propuesta: r.propuesta } : {}),
          ...(r.resumen ? { resumen: r.resumen } : {}),
          ...(r.errores ? { errores: r.errores } : {}),
        });
      } catch (error) {
        // Solo el tipo de error se loguea: el mensaje puede traer datos del proveedor.
        console.error("asistente: falló el turno", error instanceof Error ? error.name : "error");
        emitir({
          t: "error",
          mensaje:
            error instanceof ErrorEntradaAsistente
              ? "No pude leer la conversación. Probá de nuevo."
              : MENSAJE_ASISTENTE_NO_DISPONIBLE,
        });
      } finally {
        try {
          controlador.close();
        } catch {
          // ya cerrado
        }
      }
    },
  });
}

/** CSRF de un POST con cookies: el `Origin` tiene que ser el mismo host que sirve la app. */
export function origenPermitido(h: {
  origin: string | null;
  host: string | null;
  forwardedHost?: string | null;
}): boolean {
  if (!h.origin) return false;
  let host: string;
  try {
    host = new URL(h.origin).host;
  } catch {
    return false;
  }
  return host === h.host || (h.forwardedHost != null && host === h.forwardedHost);
}
