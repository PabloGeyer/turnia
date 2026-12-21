import { vencerPendientes } from "@turnia/db";
import type { DepsPagos } from "./tokens.js";

export const JOB_VENCER_PENDIENTES = "vencer-pendientes";
const LOTE_POR_DEFECTO = 100;
const MAX_LOTES = 50;

/**
 * Releases the turnos `pendiente_sena` whose plazo is over (S6), in batches until none is left
 * (or a safety cap of batches; the next minute's run continues). Logs only the count.
 */
export async function ejecutarVencer(
  deps: DepsPagos & { lote?: number },
): Promise<{ vencidos: number }> {
  let vencidos = 0;
  for (let i = 0; i < MAX_LOTES; i++) {
    const r = await vencerPendientes(deps.db, {
      ahora: deps.ahora(),
      limite: deps.lote ?? LOTE_POR_DEFECTO,
    });
    vencidos += r.vencidos.length;
    if (!r.hayMas) break;
  }
  if (vencidos > 0) deps.log("pago.vencidos", { cantidad: vencidos });
  return { vencidos };
}
