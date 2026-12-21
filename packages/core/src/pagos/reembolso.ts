import { senaReembolsable } from "../turnos/sena.js";
import { type PagoEstado, puedeReintentarReembolso } from "./estados.js";

export type MotivoReembolso =
  | "cancela_negocio"
  | "cancela_cliente_en_plazo"
  | "cancela_cliente_fuera_de_plazo"
  | "sin_pago_aprobado"
  | "ya_reembolsado"
  | "reintentos_agotados";

export interface DecisionReembolso {
  reembolsar: boolean;
  motivo: MotivoReembolso;
}

/**
 * ¿Se reembolsa la seña al cancelar? Negocio → siempre (S8); cliente → regla de
 * `senaReembolsable` (S7). Solo un pago `aprobado` (o `reembolso_fallido` con intentos
 * disponibles, para reintentar) se reembolsa; si ya está reembolsado o en curso es un no-op.
 */
export function decidirReembolso(input: {
  quienCancela: "cliente" | "negocio";
  inicioTurno: number;
  canceladoEn: number;
  reembolsableHastaHoras?: number | undefined;
  /** `intentos`: reembolsos ya fallidos del pago (0 si no se informa). */
  pago: { estado: PagoEstado; intentos?: number | undefined } | null | undefined;
}): DecisionReembolso {
  const { pago } = input;
  if (pago?.estado === "reembolso_pendiente" || pago?.estado === "reembolsado") {
    return { reembolsar: false, motivo: "ya_reembolsado" };
  }
  if (pago?.estado !== "aprobado" && pago?.estado !== "reembolso_fallido") {
    return { reembolsar: false, motivo: "sin_pago_aprobado" };
  }
  if (pago.estado === "reembolso_fallido" && !puedeReintentarReembolso(pago.intentos ?? 0)) {
    return { reembolsar: false, motivo: "reintentos_agotados" };
  }
  if (input.quienCancela === "negocio") return { reembolsar: true, motivo: "cancela_negocio" };
  const enPlazo = senaReembolsable({
    inicioTurno: input.inicioTurno,
    canceladoEn: input.canceladoEn,
    ...(input.reembolsableHastaHoras === undefined
      ? {}
      : { reembolsableHastaHoras: input.reembolsableHastaHoras }),
  });
  return enPlazo
    ? { reembolsar: true, motivo: "cancela_cliente_en_plazo" }
    : { reembolsar: false, motivo: "cancela_cliente_fuera_de_plazo" };
}
