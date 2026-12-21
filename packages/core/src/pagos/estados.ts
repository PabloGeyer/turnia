/** Estados y transiciones puras de turno y pago (Fase 4, S6–S8). Sin I/O ni reloj. */

export type TurnoEstado = "pendiente_sena" | "reservado" | "cancelado" | "completado" | "ausente";

export type PagoEstado =
  | "pendiente"
  | "aprobado"
  | "rechazado"
  | "reembolso_pendiente"
  | "reembolsado"
  | "reembolso_fallido";

export class PagosError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PagosError";
  }
}

const TURNO: Record<TurnoEstado, readonly TurnoEstado[]> = {
  pendiente_sena: ["reservado", "cancelado"],
  reservado: ["cancelado", "completado", "ausente"],
  cancelado: [],
  completado: [],
  ausente: [],
};

/**
 * Transiciones de pago permitidas. Espejo del trigger `pago_validar` de `@turnia/db`
 * (0012): un test de la base compara ambas tablas, así que no pueden divergir.
 *  - `rechazado → aprobado`: pago tardío (el turno ya venció y se liberó).
 *  - `reembolso_fallido → reembolso_pendiente`: reintento acotado (ver `REEMBOLSO_INTENTOS_MAXIMO`).
 *  - `reembolso_fallido → reembolsado`: el reembolso resultó haberse hecho.
 */
export const TRANSICIONES_PAGO: Readonly<Record<PagoEstado, readonly PagoEstado[]>> = {
  pendiente: ["aprobado", "rechazado"],
  aprobado: ["reembolso_pendiente"],
  rechazado: ["aprobado"],
  reembolso_pendiente: ["reembolsado", "reembolso_fallido"],
  reembolsado: [],
  reembolso_fallido: ["reembolso_pendiente", "reembolsado"],
};

const PAGO = TRANSICIONES_PAGO;

/** Intentos fallidos de reembolso tras los cuales ya no se reintenta solo (queda `reembolso_fallido` y se informa). */
export const REEMBOLSO_INTENTOS_MAXIMO = 5;

/** ¿Quedan reintentos automáticos para un reembolso fallido con `intentos` intentos ya hechos? */
export function puedeReintentarReembolso(intentos: number): boolean {
  return Number.isInteger(intentos) && intentos >= 0 && intentos < REEMBOLSO_INTENTOS_MAXIMO;
}

/** Devuelve `hacia` si la transición es válida; si no, lanza `PagosError`. */
export function transicionarTurno(desde: TurnoEstado, hacia: TurnoEstado): TurnoEstado {
  if (!TURNO[desde]?.includes(hacia)) {
    throw new PagosError(`Transición de turno inválida: ${desde} → ${hacia}`);
  }
  return hacia;
}

/** Devuelve `hacia` si la transición es válida; si no, lanza `PagosError`. */
export function transicionarPago(desde: PagoEstado, hacia: PagoEstado): PagoEstado {
  if (!PAGO[desde]?.includes(hacia)) {
    throw new PagosError(`Transición de pago inválida: ${desde} → ${hacia}`);
  }
  return hacia;
}

export type DecisionPagoAprobado =
  | { accion: "confirmar" }
  | { accion: "reembolsar_automatico"; motivo: "turno_vencido" | "turno_cancelado" }
  | { accion: "nada" };

/**
 * Qué hacer cuando MP informa un pago aprobado. Si el turno ya venció (aunque el
 * barrido todavía no lo cancelara) o está cancelado, el cliente pagó por un horario
 * liberado: se reembolsa solo. El vencimiento es inclusivo (`ahora >= venceEn`).
 */
export function resolverPagoAprobado(input: {
  estadoTurno: TurnoEstado;
  venceEn: number;
  ahora: number;
}): DecisionPagoAprobado {
  const { estadoTurno, venceEn, ahora } = input;
  switch (estadoTurno) {
    case "pendiente_sena":
      return ahora >= venceEn
        ? { accion: "reembolsar_automatico", motivo: "turno_vencido" }
        : { accion: "confirmar" };
    case "cancelado":
      return { accion: "reembolsar_automatico", motivo: "turno_cancelado" };
    default:
      return { accion: "nada" };
  }
}
