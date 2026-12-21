import type { ProveedorLLM } from "@turnia/ai";
import type { ConfigNegocio } from "@turnia/core";
import { ConfigError } from "@turnia/db";
import { MAX_BYTES_CONVERSACION, validarConversacion } from "../../lib/asistente/limites";
import type { ContextoAsistente } from "./contexto";
import { leerCuerpoLimitado } from "./cuerpo";
import { origenPermitido } from "./origen";
import type { LimitadorTurnos } from "./rate-limit";
import { transmitirTurno } from "./turno";

export interface DepsHttp {
  /** Orígenes permitidos (ver `origenesPermitidos`). */
  origenes: readonly string[];
  /** Usuario verificado + negocio activo de la petición, o `null`. */
  contexto(): Promise<ContextoAsistente | null>;
  limitador: LimitadorTurnos;
}

export interface DepsTurno extends DepsHttp {
  leerConfig(ctx: {
    usuarioId: string;
    negocioId: string;
  }): Promise<{ config: ConfigNegocio; version: string }>;
  llm(): ProveedorLLM;
}

export const json = (estado: number, mensaje: string, extra: Record<string, string> = {}) =>
  Response.json(
    { mensaje },
    { status: estado, headers: { "Cache-Control": "no-store", ...extra } },
  );

export const MENSAJE_DEMASIADOS =
  "Hiciste muchas consultas seguidas. Esperá unos segundos y probá de nuevo.";

/**
 * Puerta común de los endpoints del asistente: origen (CSRF) → sesión + negocio activo → cupo por
 * usuario. Todo antes de leer el cuerpo, la base o llamar a un modelo.
 */
export async function verificarPeticion(
  request: Request,
  deps: DepsHttp,
): Promise<{ ok: true; contexto: ContextoAsistente } | { ok: false; respuesta: Response }> {
  if (!origenPermitido(request.headers.get("origin"), deps.origenes)) {
    return { ok: false, respuesta: json(403, "Origen no permitido.") };
  }
  const contexto = await deps.contexto();
  if (!contexto) {
    return {
      ok: false,
      respuesta: json(401, "Iniciá sesión y elegí un negocio para usar el asistente."),
    };
  }
  const cupo = await deps.limitador.consumir(contexto.usuarioId);
  if (!cupo.permitido) {
    return {
      ok: false,
      respuesta: json(429, MENSAJE_DEMASIADOS, { "Retry-After": String(cupo.reintentarEnSeg) }),
    };
  }
  return { ok: true, contexto };
}

/** `POST /api/asistente`: un turno del Asistente en streaming (NDJSON). */
export async function manejarTurno(request: Request, deps: DepsTurno): Promise<Response> {
  const previa = await verificarPeticion(request, deps);
  if (!previa.ok) return previa.respuesta;
  const { contexto } = previa;

  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
    return json(415, "Formato no soportado.");
  }
  const cuerpo = await leerCuerpoLimitado(request, MAX_BYTES_CONVERSACION);
  if (!cuerpo.ok) return json(413, "La conversación es demasiado larga.");

  let mensajes: unknown;
  try {
    mensajes = (JSON.parse(new TextDecoder().decode(cuerpo.bytes)) as { mensajes?: unknown } | null)
      ?.mensajes;
  } catch {
    return json(400, "Pedido inválido.");
  }
  // Se valida antes de tocar la base: una entrada inválida no cuesta ni una consulta.
  const invalida = validarConversacion(mensajes);
  if (invalida) return json(400, invalida);

  let leida: Awaited<ReturnType<DepsTurno["leerConfig"]>>;
  try {
    leida = await deps.leerConfig({
      usuarioId: contexto.usuarioId,
      negocioId: contexto.negocioId,
    });
  } catch (error) {
    return error instanceof ConfigError && error.codigo === "sin_acceso"
      ? json(403, "No tenés acceso a este negocio.")
      : json(500, "No pudimos cargar la configuración del negocio.");
  }

  return new Response(
    transmitirTurno({
      llm: deps.llm(),
      mensajes,
      config: leida.config,
      version: leida.version,
      signal: request.signal,
    }),
    {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
