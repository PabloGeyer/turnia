import { autocompletarVencidos } from "@turnia/db";
import { CONFIG_PANEL_POR_DEFECTO } from "../config.js";
import type { DepsWhatsapp } from "../whatsapp/deps.js";

const MAX_LOTES_POR_PASADA = 25;

/**
 * S9: a las 48 h del fin del turno sin marcar «¿Vino?», se da por completado («si no, cuenta como vino»). `autocompletarVencidos`
 * toma de a lotes con `FOR UPDATE SKIP LOCKED` (varias pasadas a la vez y una persona marcando el mismo turno no se pisan); acá se
 * repite mientras haya más, con un tope por pasada (el resto lo toma la pasada siguiente).
 */
export async function ejecutarAutocompletar(
  deps: DepsWhatsapp,
): Promise<{ completados: number; lotes: number }> {
  const limite = deps.panel?.loteAutocompletar ?? CONFIG_PANEL_POR_DEFECTO.loteAutocompletar;
  let completados = 0;
  let lotes = 0;
  for (; lotes < MAX_LOTES_POR_PASADA; ) {
    const r = await autocompletarVencidos(deps.db, { ahora: deps.ahora(), limite });
    lotes++;
    completados += r.completados.length;
    if (!r.hayMas) break;
  }
  if (completados > 0) deps.log("panel.autocompletados", { completados, lotes });
  return { completados, lotes };
}
