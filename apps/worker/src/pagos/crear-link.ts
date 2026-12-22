import { JOB_CREAR_LINK_SENA, PayloadCrearLinkSena, referenciaExterna } from "@turnia/core";
import {
  leerPagoParaLink,
  marcarLinkNoDisponible,
  PagoError,
  registrarLinkDePago,
} from "@turnia/db";
import { type Job, UnrecoverableError } from "bullmq";
import { clasificar, FalloPermanente } from "./errores.js";
import { type DepsPagos, obtenerAccessToken } from "./tokens.js";

export { JOB_CREAR_LINK_SENA };

export interface DepsLink extends DepsPagos {
  /** Public URL Mercado Pago calls for every payment of the preference (`MP_NOTIFICATION_URL`). */
  notificationUrl: string;
}

export type ResultadoLink =
  /** The preference was created (or MP returned the one already created) and the link saved. */
  | "creado"
  /** The pago already has its link: nothing to do (a repeated or duplicated job). */
  | "ya_tenia_link"
  /** The pago or turno is no longer waiting for the seña (expired, cancelled, paid): no link. */
  | "no_pendiente"
  /** The negocio has no Mercado Pago account: the pago is marked so the panel can say it. */
  | "mp_no_conectado";

/**
 * Fase 5 · T5: el link ya existe → el cliente de la reserva (si la hizo el bot por WhatsApp) lo recibe. Idempotente (el
 * job de aviso y su mensaje usan claves por pago) y a prueba de fallos: no afecta al resultado de este job.
 */
async function avisarLink(deps: DepsLink, negocioId: string, pagoId: string): Promise<void> {
  if (!deps.avisos) return;
  try {
    await deps.avisos.linkCreado({ negocioId, pagoId });
  } catch {
    deps.log("pago.aviso_link_no_encolado", { pagoId });
  }
}

/**
 * Creates the payment link of a pending seña (S1, S5). Only the worker can read the tokens of
 * Mercado Pago, so this runs here and not in the web app that booked the turno. Idempotent: the pago
 * keeps one preference (the X-Idempotency-Key is stable per pago, and `registrarLinkDePago` sets it
 * once), and a pago that already has its link never reaches MP again. Amount, plazo and names come
 * from the database, never from the job.
 */
export async function crearLinkSena(
  deps: DepsLink,
  payload: PayloadCrearLinkSena,
): Promise<ResultadoLink> {
  const datos = await leerPagoParaLink(deps.db, payload.pagoId);
  if (!datos || datos.negocioId !== payload.negocioId)
    throw new FalloPermanente("pago_desconocido");
  if (datos.link) {
    await avisarLink(deps, datos.negocioId, datos.pagoId);
    return "ya_tenia_link";
  }
  const ahora = deps.ahora();
  if (
    datos.estado !== "pendiente" ||
    datos.turnoEstado !== "pendiente_sena" ||
    !datos.venceAt ||
    datos.venceAt.getTime() <= ahora.getTime()
  ) {
    return "no_pendiente";
  }

  let accessToken: string;
  try {
    accessToken = await obtenerAccessToken(deps, datos.negocioId);
  } catch (error) {
    if (error instanceof FalloPermanente && error.codigo === "cuenta_desconocida") {
      await marcarLinkNoDisponible(deps.db, {
        pagoId: datos.pagoId,
        codigo: "mp_no_conectado",
        ahora,
      });
      deps.log("pago.link_sin_mp", { pagoId: datos.pagoId });
      return "mp_no_conectado";
    }
    throw error;
  }

  const link = await deps.proveedor.crearLinkDePago({
    accessToken,
    turnoId: datos.turnoId,
    negocioNombre: datos.negocioNombre,
    servicio: datos.servicioNombre,
    monto: datos.monto,
    venceAt: datos.venceAt,
    notificationUrl: deps.notificationUrl,
    externalReference: referenciaExterna(datos.negocioId, datos.turnoId),
    idempotencyKey: `turnia-link-${datos.pagoId}`,
  });
  try {
    await registrarLinkDePago(deps.db, {
      pagoId: datos.pagoId,
      preferenciaId: link.preferenciaId,
      link: link.url,
      ahora: deps.ahora(),
    });
  } catch (error) {
    if (error instanceof PagoError) {
      // The turno expired or was paid while MP answered: the preference simply expires unused.
      if (error.codigo === "pago_no_pendiente") return "no_pendiente";
      if (error.codigo === "preferencia_ya_registrada") {
        // Another run saved its link first: a harmless duplicate. But a pago holding a preference
        // WITHOUT a link is not "done": nothing would ever show a link, and the preference MP just
        // created would be orphaned. Treat it as an error so the pago says why (`link_error`).
        const actual = await leerPagoParaLink(deps.db, datos.pagoId);
        if (actual?.link) {
          await avisarLink(deps, datos.negocioId, datos.pagoId);
          return "ya_tenia_link";
        }
        throw new FalloPermanente("preferencia_huerfana");
      }
    }
    throw error;
  }
  deps.log("pago.link_creado", { pagoId: datos.pagoId });
  await avisarLink(deps, datos.negocioId, datos.pagoId);
  return "creado";
}

/**
 * BullMQ wrapper: validates the payload, runs `crearLinkSena` and decides retry vs. give up.
 * A permanent failure — and a transient one on the last attempt — leaves its short code in
 * `pago.link_error` (never provider text or tokens) so the panel can show why there is no link.
 */
export async function ejecutarCrearLinkSena(
  deps: DepsLink,
  job: Pick<Job, "data" | "attemptsMade" | "opts">,
): Promise<ResultadoLink> {
  const parsed = PayloadCrearLinkSena.safeParse(job.data);
  if (!parsed.success) throw new UnrecoverableError("payload_invalido");
  const payload = parsed.data;
  try {
    return await crearLinkSena(deps, payload);
  } catch (error) {
    const { permanente, codigo } = clasificar(error);
    // A pago that is not this negocio's (or does not exist) is not ours to mark.
    if (codigo === "pago_desconocido") throw new UnrecoverableError(codigo);
    const ultimoIntento = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    if (permanente || ultimoIntento) {
      await marcarLinkNoDisponible(deps.db, {
        pagoId: payload.pagoId,
        codigo,
        ahora: deps.ahora(),
      }).catch(() => undefined);
      deps.log("pago.link_fallo", { codigo, permanente });
      if (permanente) throw new UnrecoverableError(codigo);
    } else {
      deps.log("pago.link_reintento", { codigo, intento: job.attemptsMade + 1 });
    }
    throw new Error(codigo);
  }
}
