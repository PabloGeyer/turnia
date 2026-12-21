import { reclamarWebhooksFallidos } from "@turnia/db";
import type { DepsPagos } from "./tokens.js";
import type { EventoPago } from "./webhook.js";

export const JOB_RECONCILIAR_WEBHOOKS = "reconciliar-webhooks";
const LOTE_POR_DEFECTO = 50;

/**
 * Reconciliation of payment notifications whose retries were exhausted (S3): they are NOT final,
 * because the client may have paid and MP may not redeliver. Each pass re-enqueues the `fallido`
 * events that are due (backoff 5 min → 6 h, for up to 72 h after they arrived; `reclamarWebhooksFallidos`
 * reschedules them, so a crash between claiming and enqueueing only delays the next try). The events
 * that outlived the 72 h are reported once as `pago.webhook_abandonado` (the event id only — a hash,
 * never client data) so a human can look at the payment in Mercado Pago.
 */
export async function ejecutarReconciliar(
  deps: DepsPagos & { lote?: number },
  encolar: (evento: EventoPago) => Promise<void>,
): Promise<{ reprocesados: number; abandonados: number }> {
  const r = await reclamarWebhooksFallidos(deps.db, {
    ahora: deps.ahora(),
    limite: deps.lote ?? LOTE_POR_DEFECTO,
  });
  let reprocesados = 0;
  for (const e of r.reprocesar) {
    try {
      await encolar({
        eventoId: e.eventoId,
        paymentId: e.paymentId,
        userId: e.userId,
        intento: e.intento,
      });
      reprocesados++;
    } catch {
      // Already rescheduled with backoff by the claim: the next pass tries again.
      deps.log("pago.reconciliar_error", { eventoId: e.eventoId });
    }
  }
  for (const eventoId of r.abandonados) deps.log("pago.webhook_abandonado", { eventoId });
  if (reprocesados > 0) deps.log("pago.webhooks_reprocesados", { cantidad: reprocesados });
  return { reprocesados, abandonados: r.abandonados.length };
}
