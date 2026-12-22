import {
  JOB_ENVIAR_MENSAJE_PERSONA,
  mensajeLinkSena,
  PayloadEnviarMensajePersona,
} from "@turnia/core";
import {
  asegurarUsuarioBot,
  conversacionDeTurno,
  leerConfig,
  leerConversacionParaBot,
  leerMensajePersona,
  leerPagoParaLink,
  leerTurnoDelNegocio,
  marcarEstadoEnvio,
} from "@turnia/db";
import { UnrecoverableError } from "bullmq";
import { z } from "zod";
import { type DepsWhatsapp, FalloTransitorio } from "./deps.js";
import { completarEnvio, enviarMensajeBot } from "./enviar.js";
import { diaYHora } from "./tiempo.js";

export const JOB_ENVIAR_LINK_SENA = "enviar-link-sena";
export const JOB_ENVIAR_CONFIRMACION = "enviar-confirmacion";
export { JOB_ENVIAR_MENSAJE_PERSONA };

export const PayloadEnviarLinkSena = z.object({ negocioId: z.uuid(), pagoId: z.uuid() }).strict();
export const PayloadEnviarConfirmacion = z
  .object({ negocioId: z.uuid(), turnoId: z.uuid() })
  .strict();
export { PayloadEnviarMensajePersona };

/** Ejecuta `fn` con el candado de la conversación (o difiere el job si lo tiene otro). Ver `cola.ts`. */
export type ConCandado = <T>(
  conversacionId: string,
  fn: (signal?: AbortSignal) => Promise<T>,
) => Promise<T>;

export type ResultadoAviso =
  | "enviado"
  | "ya_enviado"
  | "omitido"
  | "no_pendiente"
  | "sin_conversacion"
  | "sin_link"
  | "fallido";

const resultadoDe = (e: Awaited<ReturnType<typeof enviarMensajeBot>>): ResultadoAviso =>
  e.estado === "enviado"
    ? "enviado"
    : e.estado === "ya_enviado"
      ? "ya_enviado"
      : e.estado === "fallido"
        ? "fallido"
        : "omitido";

/**
 * `enviar-link-sena`: manda el link de la seña de una reserva hecha por el bot cuando el link ya existe (lo dispara
 * `crear-link-sena` al guardarlo, y el bot por si el link no llegó a tiempo). Misma clave de envío que el mensaje en
 * línea del bot (`link-<pagoId>`): el cliente nunca lo recibe dos veces. Dentro de la ventana, texto; fuera de ella,
 * la plantilla aprobada (o nada, con el motivo logueado).
 */
export async function enviarLinkSena(
  deps: DepsWhatsapp,
  payload: z.infer<typeof PayloadEnviarLinkSena>,
  conCandado: ConCandado,
): Promise<ResultadoAviso> {
  const pago = await leerPagoParaLink(deps.db, payload.pagoId);
  if (!pago || pago.negocioId !== payload.negocioId)
    throw new UnrecoverableError("pago_desconocido");
  if (pago.estado !== "pendiente" || pago.turnoEstado !== "pendiente_sena") return "no_pendiente";
  if (!pago.link) {
    if (pago.linkError) return "sin_link";
    // Todavía no se creó: el job reintenta con espera (y `crear-link-sena` lo vuelve a disparar al crearlo).
    throw new FalloTransitorio("link_aun_no");
  }
  const cd = await conversacionDeTurno(deps.db, {
    negocioId: pago.negocioId,
    turnoId: pago.turnoId,
  });
  if (!cd) return "sin_conversacion";
  const link = pago.link;
  return conCandado(cd.conversacionId, async (signal) => {
    const conv = await leerConversacionParaBot(deps.db, cd.conversacionId);
    if (!conv) return "sin_conversacion";
    const e = await enviarMensajeBot(deps, {
      conv,
      tipo: "link_sena",
      autor: "sistema",
      texto: mensajeLinkSena({ monto: pago.monto, link }),
      claveEnvio: `link-${pago.pagoId}`,
      ...(signal ? { signal } : {}),
      plantilla: {
        nombre: deps.plantillas.linkSena,
        parametros: [String(pago.monto), link],
      },
    });
    return resultadoDe(e);
  });
}

/**
 * `enviar-confirmacion`: el «✅ Listo, viernes 15:30» cuando se acredita la seña (`confirmarPago` → turno `reservado`). Lo
 * encola `procesar-pago`. Dentro de la ventana, texto; fuera de ella, la plantilla aprobada. Clave `confirmacion-<turnoId>`.
 */
export async function enviarConfirmacion(
  deps: DepsWhatsapp,
  payload: z.infer<typeof PayloadEnviarConfirmacion>,
  conCandado: ConCandado,
): Promise<ResultadoAviso> {
  const cd = await conversacionDeTurno(deps.db, {
    negocioId: payload.negocioId,
    turnoId: payload.turnoId,
  });
  if (!cd) return "sin_conversacion";
  const usuarioId = await asegurarUsuarioBot(deps.db, payload.negocioId);
  const ctx = { usuarioId, negocioId: payload.negocioId };
  const turno = await leerTurnoDelNegocio(deps.dbApp, ctx, payload.turnoId);
  if (turno?.estado !== "reservado" || turno.clienteId !== cd.clienteId) return "no_pendiente";
  const { config } = await leerConfig(deps.dbApp, ctx);
  const cuando = diaYHora(turno.inicio, deps.ahora(), config.zonaHoraria);
  return conCandado(cd.conversacionId, async (signal) => {
    const conv = await leerConversacionParaBot(deps.db, cd.conversacionId);
    if (!conv) return "sin_conversacion";
    const e = await enviarMensajeBot(deps, {
      conv,
      tipo: "texto",
      autor: "sistema",
      texto: `✅ Listo, ${cuando}. ¡Te esperamos!`,
      claveEnvio: `confirmacion-${payload.turnoId}`,
      ...(signal ? { signal } : {}),
      plantilla: {
        nombre: deps.plantillas.turnoConfirmado,
        parametros: [turno.servicioNombre, cuando],
      },
    });
    return resultadoDe(e);
  });
}

/**
 * `enviar-mensaje-persona` (contrato con `apps/web`): envía por WhatsApp lo que una persona del negocio escribió en la
 * bandeja. El mensaje ya está guardado (`pendiente`, autor `persona`): acá solo se manda y se deja el estado. Si el cliente
 * fue borrado (se borró el texto) se cancela; un mensaje que ya no está pendiente no se vuelve a mandar.
 */
export async function enviarMensajePersona(
  deps: DepsWhatsapp,
  payload: z.infer<typeof PayloadEnviarMensajePersona>,
  conCandado: ConCandado,
): Promise<ResultadoAviso> {
  const m = await leerMensajePersona(deps.db, payload);
  if (!m) throw new UnrecoverableError("mensaje_desconocido");
  if (m.estadoEnvio !== "pendiente") return "ya_enviado";
  return conCandado(m.conversacionId, async (signal) => {
    const actual = await leerMensajePersona(deps.db, payload);
    if (actual?.estadoEnvio !== "pendiente") return "ya_enviado";
    const conv = await leerConversacionParaBot(deps.db, actual.conversacionId);
    if (!conv || conv.borrado || actual.contenido === null) {
      await marcarEstadoEnvio(deps.db, { mensajeId: actual.mensajeId, estado: "cancelado" });
      deps.log("wa.persona_cancelada", { motivo: "cliente_borrado" });
      return "omitido";
    }
    const r = await completarEnvio(
      deps,
      conv,
      actual.mensajeId,
      { texto: actual.contenido },
      signal,
    );
    return r.estado === "enviado" ? "enviado" : r.estado === "fallido" ? "fallido" : "omitido";
  });
}
