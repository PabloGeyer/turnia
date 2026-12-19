/** Reglas puras de seña (S10, S3): sin I/O ni reloj. Montos en pesos enteros. */

export type SenaConfig =
  | { tipo: "ninguna" }
  | { tipo: "fija"; monto: number }
  | { tipo: "porcentaje"; porcentaje: number };

/** Seña de un servicio: `"heredar"` usa la del negocio (S10). */
export type SenaOverride = "heredar" | SenaConfig;

export const REEMBOLSABLE_HASTA_HORAS_POR_DEFECTO = 24;

const MS_POR_HORA = 3_600_000;

export class SenaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SenaError";
  }
}

function validarConfig(c: SenaConfig, campo: string): void {
  switch (c?.tipo) {
    case "ninguna":
      return;
    case "fija":
      if (!Number.isInteger(c.monto) || c.monto <= 0) {
        throw new SenaError(`${campo}.monto debe ser un entero de pesos mayor a 0`);
      }
      return;
    case "porcentaje":
      if (!Number.isInteger(c.porcentaje) || c.porcentaje < 1 || c.porcentaje > 100) {
        throw new SenaError(`${campo}.porcentaje debe ser un entero entre 1 y 100`);
      }
      return;
    default:
      throw new SenaError(`${campo}.tipo inválido (ninguna, fija o porcentaje)`);
  }
}

/**
 * Seña en pesos enteros. El override del servicio (si no es `"heredar"`) reemplaza
 * a la config del negocio. Porcentaje: se redondea a pesos enteros, mitad hacia arriba.
 * Fija: se limita al precio (la seña nunca supera el precio). Precio 0 → 0.
 */
export function calcularSena(
  precio: number,
  configNegocio: SenaConfig,
  overrideServicio: SenaOverride = "heredar",
): number {
  if (!Number.isInteger(precio) || precio < 0) {
    throw new SenaError("precio debe ser un entero de pesos mayor o igual a 0");
  }
  validarConfig(configNegocio, "configNegocio");
  if (overrideServicio !== "heredar") validarConfig(overrideServicio, "overrideServicio");
  const c = overrideServicio === "heredar" ? configNegocio : overrideServicio;
  switch (c.tipo) {
    case "ninguna":
      return 0;
    case "fija":
      return Math.min(c.monto, precio);
    case "porcentaje":
      // Aritmética entera: floor((precio*p + 50) / 100) = redondeo mitad hacia arriba.
      return Math.floor((precio * c.porcentaje + 50) / 100);
  }
}

/**
 * ¿Se reembolsa la seña? Verdadero si la cancelación ocurre al menos
 * `reembolsableHastaHoras` (por defecto 24) antes del inicio; justo en el límite
 * es reembolsable. Instantes en ms epoch UTC.
 */
export function senaReembolsable(input: {
  inicioTurno: number;
  canceladoEn: number;
  reembolsableHastaHoras?: number;
}): boolean {
  const {
    inicioTurno,
    canceladoEn,
    reembolsableHastaHoras = REEMBOLSABLE_HASTA_HORAS_POR_DEFECTO,
  } = input;
  if (!Number.isFinite(inicioTurno)) throw new SenaError("inicioTurno debe ser un instante válido");
  if (!Number.isFinite(canceladoEn)) throw new SenaError("canceladoEn debe ser un instante válido");
  if (!Number.isFinite(reembolsableHastaHoras) || reembolsableHastaHoras < 0) {
    throw new SenaError("reembolsableHastaHoras debe ser un número mayor o igual a 0");
  }
  return inicioTurno - canceladoEn >= reembolsableHastaHoras * MS_POR_HORA;
}
