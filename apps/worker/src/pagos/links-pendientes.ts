import type { PayloadCrearLinkSena } from "@turnia/core";
import { listarPagosSinLink } from "@turnia/db";
import type { DepsPagos } from "./tokens.js";

export const JOB_ENCOLAR_LINKS_PENDIENTES = "encolar-links-pendientes";
const LOTE_POR_DEFECTO = 100;
/** The web app enqueues right after booking: only look at pagos older than this (ms). */
const ANTIGUEDAD_MINIMA_MS = 60_000;

/**
 * Safety net for `crear-link-sena` (S1, S5): the web app enqueues the job after booking, but if Redis
 * was down at that moment the pago would stay without a link until its turno expires. Every minute this
 * finds the `pendiente` pagos with no link and no error whose turno still has time left and enqueues
 * the job for them with the SAME jobId the web app uses (`link-sena-<pagoId>`), so a pago that already
 * has a job in the queue collapses instead of getting a second preference. A queue failure is logged
 * (ids only) and the next pass tries again.
 */
export async function ejecutarEncolarLinksPendientes(
  deps: DepsPagos & { lote?: number; minAntiguedadMs?: number },
  encolar: (payload: PayloadCrearLinkSena) => Promise<void>,
): Promise<{ encolados: number }> {
  const pendientes = await listarPagosSinLink(deps.db, {
    ahora: deps.ahora(),
    limite: deps.lote ?? LOTE_POR_DEFECTO,
    minAntiguedadMs: deps.minAntiguedadMs ?? ANTIGUEDAD_MINIMA_MS,
  });
  let encolados = 0;
  for (const p of pendientes) {
    try {
      await encolar({ negocioId: p.negocioId, pagoId: p.pagoId });
      encolados++;
    } catch {
      deps.log("pago.links_pendientes_error", { pagoId: p.pagoId });
    }
  }
  if (encolados > 0) deps.log("pago.links_pendientes_encolados", { cantidad: encolados });
  return { encolados };
}
