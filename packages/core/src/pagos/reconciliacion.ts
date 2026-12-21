/**
 * A payment notification whose processing exhausted its retries (Mercado Pago unreachable, say) is
 * NOT final: the client may have paid. It stays `fallido`, MP's redeliveries reprocess it, and a
 * periodic job re-enqueues it with backoff for up to 72 hours; after that it raises an alert.
 */
export const RECONCILIACION_PLAZO_MS = 72 * 60 * 60_000;

const ESPERA_BASE_MS = 5 * 60_000;
export const RECONCILIACION_TOPE_ESPERA_MS = 6 * 60 * 60_000;

/** Wait before the next reconciliation pass after `reprocesos` passes already scheduled: 5 min, doubling, capped at 6 h. */
export function esperaReprocesoMs(reprocesos: number): number {
  if (!Number.isInteger(reprocesos) || reprocesos < 0) {
    throw new RangeError("reprocesos debe ser un entero no negativo");
  }
  // 5 min * 2^13 already exceeds the cap; avoid computing huge powers.
  if (reprocesos >= 13) return RECONCILIACION_TOPE_ESPERA_MS;
  return Math.min(ESPERA_BASE_MS * 2 ** reprocesos, RECONCILIACION_TOPE_ESPERA_MS);
}
