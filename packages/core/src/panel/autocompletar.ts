import type { TurnoEstado } from "../pagos/estados.js";

/** S9: a las 48 h sin marcar, el turno se da por completado ("si no, cuenta como vino"). */
export const AUTOCOMPLETAR_HORAS = 48;

type Instante = number | Date;

function ms(v: Instante): number {
  return v instanceof Date ? v.getTime() : v;
}

/**
 * `true` si el turno sigue `reservado` y pasaron al menos 48 h desde su `fin`
 * (exactamente 48 h = se completa). Cualquier otro estado, o una fecha inválida, es `false`:
 * lo que el negocio ya marcó (completado/ausente) o canceló nunca se pisa.
 */
export function debeAutocompletar(
  turno: { estado: TurnoEstado; fin: Instante },
  ahora: Instante,
): boolean {
  if (turno.estado !== "reservado") return false;
  const fin = ms(turno.fin);
  const now = ms(ahora);
  if (!Number.isFinite(fin) || !Number.isFinite(now)) return false;
  return fin + AUTOCOMPLETAR_HORAS * 3_600_000 <= now;
}
