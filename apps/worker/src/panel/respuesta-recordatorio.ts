import {
  asegurarUsuarioBot,
  cancelarTurno,
  leerConfig,
  leerConversacionParaBot,
  leerTurnoDelNegocio,
  listarTurnosDeCliente,
  ReservaError,
  registrarConfirmacionRecordatorio,
} from "@turnia/db";
import { z } from "zod";
import type { ConCandado } from "../whatsapp/avisos.js";
import type { DepsWhatsapp } from "../whatsapp/deps.js";
import { enviarMensajeBot } from "../whatsapp/enviar.js";
import { diaYHora, pesos } from "../whatsapp/tiempo.js";

/*
 * La respuesta a los botones del recordatorio (Fase 6 · S8): «Confirmo» registra la confirmación; «Cancelar» cancela el turno con la
 * regla de seña (como el cliente: reembolso solo dentro del plazo) y le dice qué pasó con la plata. El payload del botón trae el id
 * del turno y NO es una credencial: el cliente sale SIEMPRE de la conversación de donde llegó la respuesta, y el turno tiene que ser
 * suyo (si es de otro cliente, de otro negocio o no existe, la respuesta es la misma: «No encontré ese turno»).
 */

export const JOB_RESPONDER_RECORDATORIO = "responder-recordatorio";

export const PayloadResponderRecordatorio = z
  .object({
    negocioId: z.uuid(),
    conversacionId: z.uuid(),
    /** El mensaje entrante del botón (ya guardado y marcado atendido): la respuesta es idempotente por él. */
    mensajeId: z.uuid(),
    accion: z.enum(["confirmo", "cancelar"]),
    turnoId: z.uuid(),
  })
  .strict();
export type PayloadResponderRecordatorio = z.infer<typeof PayloadResponderRecordatorio>;

const PAYLOAD_BOTON =
  /^rec:([cx]):([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

/** `rec:c:<turnoId>` (Confirmo) o `rec:x:<turnoId>` (Cancelar); cualquier otra cosa no es de un recordatorio. */
export function parsearPayloadBoton(
  payload: string,
): { accion: "confirmo" | "cancelar"; turnoId: string } | null {
  const m = PAYLOAD_BOTON.exec(payload);
  if (!m) return null;
  return {
    accion: m[1] === "c" ? "confirmo" : "cancelar",
    turnoId: (m[2] as string).toLowerCase(),
  };
}

export const TEXTO_NO_ENCONTRADO = "No encontré ese turno. Si necesitás algo, escribinos por acá.";

export type ResultadoRespuestaRecordatorio =
  | "descartado"
  | "confirmado"
  | "cancelado"
  | "sin_cambios"
  | "omitido";

export async function responderRecordatorio(
  deps: DepsWhatsapp,
  payload: PayloadResponderRecordatorio,
  conCandado: ConCandado,
): Promise<ResultadoRespuestaRecordatorio> {
  const previa = await leerConversacionParaBot(deps.db, payload.conversacionId);
  if (!previa || previa.negocioId !== payload.negocioId || previa.borrado) return "descartado";
  return conCandado(payload.conversacionId, async (signal) => {
    const conv = await leerConversacionParaBot(deps.db, payload.conversacionId);
    if (!conv || conv.negocioId !== payload.negocioId || conv.borrado) return "descartado";
    const ahora = deps.ahora();
    const usuarioId = await asegurarUsuarioBot(deps.db, conv.negocioId);
    const ctx = { usuarioId, negocioId: conv.negocioId };
    const { config } = await leerConfig(deps.dbApp, ctx);
    const zona = config.zonaHoraria;
    let texto = TEXTO_NO_ENCONTRADO;
    let resultado: ResultadoRespuestaRecordatorio = "sin_cambios";

    if (payload.accion === "confirmo") {
      const r = await registrarConfirmacionRecordatorio(deps.db, {
        turnoId: payload.turnoId,
        clienteId: conv.clienteId,
        ahora,
      });
      if (r.resultado === "confirmado" || r.resultado === "ya_confirmado") {
        const t = await leerTurnoDelNegocio(deps.dbApp, ctx, payload.turnoId);
        texto = t
          ? `¡Gracias por confirmar! Te esperamos ${diaYHora(t.inicio, ahora, zona)}.`
          : "¡Gracias por confirmar! Te esperamos.";
        resultado = r.resultado === "confirmado" ? "confirmado" : "sin_cambios";
      } else if (r.resultado === "turno_no_reservado") {
        texto = "Ese turno ya no está vigente.";
      } else if (r.resultado === "turno_ya_empezo") {
        texto = "Ese turno ya empezó.";
      }
    } else {
      // El mismo guard que el bot: solo los turnos próximos DE ESTE cliente (`cliente_id` de la conversación).
      const propios = await listarTurnosDeCliente(deps.dbApp, ctx, {
        clienteId: conv.clienteId,
        ahora,
        limite: 50,
      });
      const t = propios.find((x) => x.id === payload.turnoId && x.clienteId === conv.clienteId);
      if (!t) {
        const previo = await leerTurnoDelNegocio(deps.dbApp, ctx, payload.turnoId);
        if (previo?.clienteId === conv.clienteId && previo.estado === "cancelado") {
          texto = "Tu turno ya estaba cancelado.";
        }
      } else {
        try {
          const c = await cancelarTurno(deps.dbApp, ctx, {
            turnoId: t.id,
            ahora,
            quienCancela: "cliente",
          });
          const cuando = diaYHora(t.inicio, ahora, zona);
          const base = `Listo, cancelé tu turno de ${t.servicioNombre} (${cuando}).`;
          if (c.pago?.estado === "reembolso_pendiente") {
            texto = `${base} Te devolvemos la seña de ${pesos(c.reembolso)}.`;
          } else if (c.pago?.estado === "aprobado") {
            texto = `${base} Como faltaban menos de ${config.sena.reembolsableHastaHoras} horas para el turno, la seña de ${pesos(c.pago.monto)} no se devuelve.`;
          } else {
            texto = base;
          }
          resultado = "cancelado";
        } catch (error) {
          if (!(error instanceof ReservaError)) throw error;
          texto =
            error.codigo === "turno_pasado"
              ? "Ese turno ya empezó, así que no se puede cancelar por acá."
              : error.codigo === "turno_ya_cancelado"
                ? "Tu turno ya estaba cancelado."
                : TEXTO_NO_ENCONTRADO;
        }
      }
    }
    const e = await enviarMensajeBot(deps, {
      conv,
      tipo: "texto",
      autor: "sistema",
      texto,
      // Idempotente por el botón tocado: un reintento del job no manda la respuesta dos veces.
      claveEnvio: `recordatorio-resp-${payload.mensajeId}`,
      ...(signal ? { signal } : {}),
    });
    deps.log("panel.recordatorio_respuesta", {
      accion: payload.accion,
      resultado,
      envio: e.estado,
    });
    return e.estado === "omitido" && resultado === "sin_cambios" ? "omitido" : resultado;
  });
}
