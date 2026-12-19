import { fechaLocalDe, inicioDelDia, sumarDias, validarZonaHoraria } from "./tiempo.js";
import {
  DisponibilidadError,
  type Slot,
  type TurnoOcupado,
  ZONA_HORARIA_POR_DEFECTO,
} from "./types.js";

/**
 * Deterministic assignment for "me da igual" (S4).
 *
 * Rule: among the slot's free professionals pick the one with the fewest
 * booked minutes on the slot's local day (turnos ocupados clipped to that day,
 * margin included since `fin` includes it); ties go to the smallest id
 * (plain string comparison). The result never depends on input order.
 */
export function elegirProfesional(
  slot: Pick<Slot, "inicio" | "profesionalIds">,
  turnosOcupados: readonly TurnoOcupado[],
  zonaHoraria: string = ZONA_HORARIA_POR_DEFECTO,
): string {
  if (slot.profesionalIds.length === 0) {
    throw new DisponibilidadError("slot sin profesionales: no hay a quién asignar");
  }
  validarZonaHoraria(zonaHoraria);
  const fecha = fechaLocalDe(slot.inicio.getTime(), zonaHoraria);
  const diaInicio = inicioDelDia(fecha, zonaHoraria);
  const diaFin = inicioDelDia(sumarDias(fecha, 1), zonaHoraria);

  const minutos = (id: string): number =>
    turnosOcupados
      .filter((t) => t.profesionalId === id)
      .reduce((acc, t) => {
        const ini = Math.max(t.inicio.getTime(), diaInicio);
        const fin = Math.min(t.fin.getTime(), diaFin);
        return acc + Math.max(0, fin - ini) / 60_000;
      }, 0);

  const ordenados = [...slot.profesionalIds].sort(
    (a, b) => minutos(a) - minutos(b) || (a < b ? -1 : a > b ? 1 : 0),
  );
  return ordenados[0] as string;
}
