import { describe, expect, it } from "vitest";
import {
  PagosError,
  puedeReintentarReembolso,
  REEMBOLSO_INTENTOS_MAXIMO,
  resolverPagoAprobado,
  TRANSICIONES_PAGO,
  transicionarPago,
  transicionarTurno,
} from "./estados.js";

const T0 = 1_000_000_000_000;
const MIN = 60_000;

describe("transicionarTurno", () => {
  it("pendiente_sena → reservado y → cancelado", () => {
    expect(transicionarTurno("pendiente_sena", "reservado")).toBe("reservado");
    expect(transicionarTurno("pendiente_sena", "cancelado")).toBe("cancelado");
  });
  it("transiciones existentes", () => {
    expect(transicionarTurno("reservado", "cancelado")).toBe("cancelado");
    expect(transicionarTurno("reservado", "completado")).toBe("completado");
    expect(transicionarTurno("reservado", "ausente")).toBe("ausente");
  });
  it("rechaza las inválidas con error claro", () => {
    expect(() => transicionarTurno("pendiente_sena", "completado")).toThrow(PagosError);
    expect(() => transicionarTurno("pendiente_sena", "completado")).toThrow(
      "Transición de turno inválida: pendiente_sena → completado",
    );
    expect(() => transicionarTurno("cancelado", "reservado")).toThrow(PagosError);
    expect(() => transicionarTurno("completado", "cancelado")).toThrow(PagosError);
    expect(() => transicionarTurno("reservado", "pendiente_sena")).toThrow(PagosError);
  });
});

describe("transicionarPago", () => {
  it("camino feliz y reembolso", () => {
    expect(transicionarPago("pendiente", "aprobado")).toBe("aprobado");
    expect(transicionarPago("pendiente", "rechazado")).toBe("rechazado");
    expect(transicionarPago("aprobado", "reembolso_pendiente")).toBe("reembolso_pendiente");
    expect(transicionarPago("reembolso_pendiente", "reembolsado")).toBe("reembolsado");
    expect(transicionarPago("reembolso_pendiente", "reembolso_fallido")).toBe("reembolso_fallido");
    expect(transicionarPago("reembolso_fallido", "reembolso_pendiente")).toBe(
      "reembolso_pendiente",
    );
  });
  it("rechaza las inválidas", () => {
    expect(() => transicionarPago("pendiente", "reembolsado")).toThrow(
      "Transición de pago inválida: pendiente → reembolsado",
    );
    expect(() => transicionarPago("reembolsado", "aprobado")).toThrow(PagosError);
    expect(() => transicionarPago("rechazado", "reembolso_pendiente")).toThrow(PagosError);
    expect(() => transicionarPago("reembolsado", "reembolso_pendiente")).toThrow(PagosError);
  });
  it("pago tardío: rechazado → aprobado (el horario ya venció)", () => {
    expect(transicionarPago("rechazado", "aprobado")).toBe("aprobado");
  });
  it("un reembolso fallido puede terminar reembolsado (la base lo permite)", () => {
    expect(transicionarPago("reembolso_fallido", "reembolsado")).toBe("reembolsado");
  });
  it("expone la tabla de transiciones completa (la usa el test que la compara con la base)", () => {
    expect(TRANSICIONES_PAGO.rechazado).toEqual(["aprobado"]);
    expect(TRANSICIONES_PAGO.reembolsado).toEqual([]);
  });
});

describe("reintentos de reembolso", () => {
  it("máximo 5 intentos fallidos; con 5 ya no se reintenta solo", () => {
    expect(REEMBOLSO_INTENTOS_MAXIMO).toBe(5);
    expect(puedeReintentarReembolso(0)).toBe(true);
    expect(puedeReintentarReembolso(4)).toBe(true);
    expect(puedeReintentarReembolso(5)).toBe(false);
    expect(puedeReintentarReembolso(6)).toBe(false);
  });
});

describe("resolverPagoAprobado (aprobación tardía)", () => {
  const venceEn = T0 + 30 * MIN;
  it("antes del vencimiento → confirmar", () => {
    expect(
      resolverPagoAprobado({ estadoTurno: "pendiente_sena", venceEn, ahora: venceEn - 1 }),
    ).toEqual({ accion: "confirmar" });
  });
  it("justo en el vencimiento ya está vencido → reembolso automático", () => {
    expect(
      resolverPagoAprobado({ estadoTurno: "pendiente_sena", venceEn, ahora: venceEn }),
    ).toEqual({
      accion: "reembolsar_automatico",
      motivo: "turno_vencido",
    });
  });
  it("turno ya cancelado → reembolso automático", () => {
    expect(resolverPagoAprobado({ estadoTurno: "cancelado", venceEn, ahora: T0 })).toEqual({
      accion: "reembolsar_automatico",
      motivo: "turno_cancelado",
    });
  });
  it("turno ya confirmado → nada (idempotente)", () => {
    for (const estadoTurno of ["reservado", "completado", "ausente"] as const) {
      expect(resolverPagoAprobado({ estadoTurno, venceEn, ahora: venceEn + 1 })).toEqual({
        accion: "nada",
      });
    }
  });
});
