import { crearProveedoresDesdeEnv } from "@turnia/ai";
import { ConfigError, leerConfig } from "@turnia/db";
import { headers } from "next/headers";
import { MAX_BYTES_CONVERSACION } from "../../../lib/asistente/limites";
import { contextoDeLaPeticion } from "../../../server/asistente/contexto";
import { origenPermitido, transmitirTurno } from "../../../server/asistente/turno";
import { getAppDb } from "../../../server/db";

export const dynamic = "force-dynamic";

const json = (estado: number, mensaje: string) =>
  Response.json({ mensaje }, { status: estado, headers: { "Cache-Control": "no-store" } });

/** Un turno del Asistente en streaming (NDJSON). Solo el negocio activo de la sesión; nunca un id del cliente. */
export async function POST(request: Request): Promise<Response> {
  const h = await headers();
  if (
    !origenPermitido({
      origin: h.get("origin"),
      host: h.get("host"),
      forwardedHost: h.get("x-forwarded-host"),
    })
  ) {
    return json(403, "Origen no permitido.");
  }
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
    return json(415, "Formato no soportado.");
  }

  const contexto = await contextoDeLaPeticion();
  if (!contexto) return json(401, "Iniciá sesión y elegí un negocio para usar el asistente.");

  const largo = Number(request.headers.get("content-length") ?? "0");
  if (largo > MAX_BYTES_CONVERSACION) return json(413, "La conversación es demasiado larga.");
  const texto = await request.text();
  if (texto.length > MAX_BYTES_CONVERSACION)
    return json(413, "La conversación es demasiado larga.");

  let cuerpo: unknown;
  try {
    cuerpo = JSON.parse(texto);
  } catch {
    return json(400, "Pedido inválido.");
  }
  const mensajes = (cuerpo as { mensajes?: unknown } | null)?.mensajes;

  let leida: Awaited<ReturnType<typeof leerConfig>>;
  try {
    leida = await leerConfig(getAppDb(), {
      usuarioId: contexto.usuarioId,
      negocioId: contexto.negocioId,
    });
  } catch (error) {
    return error instanceof ConfigError && error.codigo === "sin_acceso"
      ? json(403, "No tenés acceso a este negocio.")
      : json(500, "No pudimos cargar la configuración del negocio.");
  }

  const { llm } = crearProveedoresDesdeEnv();
  const stream = transmitirTurno({
    llm,
    mensajes,
    config: leida.config,
    version: leida.version,
    signal: request.signal,
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
