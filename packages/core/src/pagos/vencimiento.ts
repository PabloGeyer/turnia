import { PagosError, type TurnoEstado } from "./estados.js";

/** Plazo de la seña pendiente (S6): 30 minutos, configurable entre 5 y 1440. */
export const PLAZO_SENA_MIN_POR_DEFECTO = 30;
export const PLAZO_SENA_MIN_MINIMO = 5;
export const PLAZO_SENA_MIN_MAXIMO = 1440;

/** Instante (ms epoch) en que vence una seña creada en `creadoEn`. */
export function venceEn(creadoEn: number, minutos: number = PLAZO_SENA_MIN_POR_DEFECTO): number {
  if (!Number.isFinite(creadoEn)) throw new PagosError("creadoEn debe ser un instante válido");
  if (
    !Number.isInteger(minutos) ||
    minutos < PLAZO_SENA_MIN_MINIMO ||
    minutos > PLAZO_SENA_MIN_MAXIMO
  ) {
    throw new PagosError(
      `El plazo de la seña debe ser un entero de minutos entre ${PLAZO_SENA_MIN_MINIMO} y ${PLAZO_SENA_MIN_MAXIMO}`,
    );
  }
  return creadoEn + minutos * 60_000;
}

/** Un turno `pendiente_sena` vence exactamente en `venceEn` (inclusivo). */
export function estaVencido(
  turno: { estado: TurnoEstado; venceEn: number },
  ahora: number,
): boolean {
  return turno.estado === "pendiente_sena" && ahora >= turno.venceEn;
}
