import { parsearReferencia } from "@turnia/core";
import { cerrarWebhookEvento, confirmarPago, marcarWebhookFallido } from "@turnia/db";
import { ErrorPagos, type Pago } from "@turnia/pagos";
import { type Job, UnrecoverableError } from "bullmq";
import { z } from "zod";
import { clasificar, FalloPermanente } from "./errores.js";
import { type DepsPagos, negociosDeMpUser, obtenerAccessToken } from "./tokens.js";
import type { EventoPago } from "./webhook.js";

export const JOB_PROCESAR_PAGO = "procesar-pago";

const EventoSchema = z.object({
  eventoId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  paymentId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  userId: z
    .string()
    .regex(/^[0-9]{1,20}$/)
    .nullable(),
  intento: z.number().int().min(0).max(1000).default(0),
});

/** Results after which a refund is due, so the refund job should run now instead of waiting for its schedule. */
const REEMBOLSO_DEBIDO = new Set(["tardio", "pago_distinto", "monto_invalido"]);

/** A token that no longer works (revoked, unreadable): another negocio of the same MP account may still have a good one. */
function tokenInservible(error: unknown): boolean {
  return (
    (error instanceof ErrorPagos && error.codigo === "token_invalido") ||
    (error instanceof FalloPermanente && error.codigo === "tokens_ilegibles")
  );
}

/**
 * Applies one Mercado Pago payment notification. The body is never trusted: the payment is queried
 * to MP with the token of a negocio that connected the seller account, and only what MP answers
 * (status, amount, external_reference) reaches `confirmarPago`. The same MP account can be connected
 * to several negocios, so the negocio is the one in the payment's `external_reference` — which must
 * be one of those that connected that account, never an arbitrary one. Returns the short result
 * code stored in `webhook_evento.resultado`; throws `FalloPermanente` for failures retrying cannot fix.
 */
export async function procesarPago(deps: DepsPagos, evento: EventoPago): Promise<string> {
  const candidatos = evento.userId ? await negociosDeMpUser(deps.db, evento.userId) : [];
  if (candidatos.length === 0) throw new FalloPermanente("cuenta_desconocida");

  let pago: Pago | undefined;
  for (const [i, candidato] of candidatos.entries()) {
    try {
      const accessToken = await obtenerAccessToken(deps, candidato);
      pago = await deps.proveedor.consultarPago({ accessToken, paymentId: evento.paymentId });
      break;
    } catch (error) {
      if (i < candidatos.length - 1 && tokenInservible(error)) continue;
      throw error;
    }
  }
  if (!pago) throw new FalloPermanente("cuenta_desconocida");
  if (pago.id !== evento.paymentId) throw new FalloPermanente("pago_inconsistente");

  if (pago.estado !== "aprobado") {
    return pago.estado === "reembolsado" || pago.estado === "contracargo"
      ? `ignorado_${pago.estado}`
      : "no_aprobado";
  }
  const referencia = parsearReferencia(pago.externalReference);
  if (!referencia || !candidatos.includes(referencia.negocioId)) {
    throw new FalloPermanente("referencia_invalida");
  }
  const negocioId = referencia.negocioId;
  // Paid in time counts as paid in time even if the job runs late (queue backlog, outage): use the
  // instant MP approved it (never in the future). `confirmarPago` still refunds it when the turno
  // was already released.
  const ahora = deps.ahora();
  const aprobadoAt =
    pago.fechaAprobacion && pago.fechaAprobacion.getTime() < ahora.getTime()
      ? pago.fechaAprobacion
      : ahora;
  const confirmacion = await confirmarPago(deps.db, {
    negocioId,
    turnoId: referencia.turnoId,
    mpPaymentId: pago.id,
    monto: pago.monto,
    ahora: aprobadoAt,
  });
  if (confirmacion.resultado === "confirmado" && deps.avisos) {
    // Fase 5 · T5: el cliente que reservó por WhatsApp recibe el «✅ Listo» (el job de aviso decide si hay conversación).
    try {
      await deps.avisos.pagoConfirmado({ negocioId, turnoId: referencia.turnoId });
    } catch {
      deps.log("pago.aviso_confirmacion_no_encolado", { turnoId: referencia.turnoId });
    }
  }
  return confirmacion.resultado;
}

export interface ResultadoJobPago {
  resultado: string;
  reembolsoDebido: boolean;
}

/** BullMQ wrapper: validates the payload, closes the `webhook_evento`, decides retry vs. give up. */
export async function ejecutarProcesarPago(
  deps: DepsPagos,
  job: Pick<Job, "data" | "attemptsMade" | "opts">,
): Promise<ResultadoJobPago> {
  const parsed = EventoSchema.safeParse(job.data);
  if (!parsed.success) throw new UnrecoverableError("evento_invalido");
  const evento = parsed.data;
  const cerrar = (resultado: string) =>
    cerrarWebhookEvento(deps.db, {
      proveedor: "mercadopago",
      eventoId: evento.eventoId,
      resultado,
      ahora: deps.ahora(),
    });
  try {
    const resultado = await procesarPago(deps, evento);
    await cerrar(resultado);
    deps.log("pago.webhook_procesado", { resultado });
    return { resultado, reembolsoDebido: REEMBOLSO_DEBIDO.has(resultado) };
  } catch (error) {
    const { permanente, codigo } = clasificar(error);
    if (permanente) {
      await cerrar(codigo);
      deps.log("pago.webhook_fallo_permanente", { codigo });
      throw new UnrecoverableError(codigo);
    }
    const ultimoIntento = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    if (ultimoIntento) {
      // NOT final: the client may have paid. The event stays `fallido` so MP's redeliveries and the
      // reconciliation job process it again (see `ejecutarReconciliar`).
      await marcarWebhookFallido(deps.db, {
        proveedor: "mercadopago",
        eventoId: evento.eventoId,
        resultado: "reintentos_agotados",
        ahora: deps.ahora(),
      });
      deps.log("pago.webhook_agotado", { codigo });
    } else {
      deps.log("pago.webhook_reintento", { codigo, intento: job.attemptsMade + 1 });
    }
    throw new Error(codigo);
  }
}
