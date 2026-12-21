import { describe, expect, it } from "vitest";
import { decidirReembolso } from "./reembolso.js";

const H = 3_600_000;
const inicio = 1_000_000_000_000;
const base = {
  inicioTurno: inicio,
  reembolsableHastaHoras: 24,
  pago: { estado: "aprobado" as const },
};

describe("decidirReembolso", () => {
  it("negocio cancela → siempre, incluso sobre la hora (S8)", () => {
    expect(decidirReembolso({ ...base, quienCancela: "negocio", canceladoEn: inicio + H })).toEqual(
      {
        reembolsar: true,
        motivo: "cancela_negocio",
      },
    );
  });
  it("cliente a 24 h exactas → reembolsa (S7)", () => {
    expect(
      decidirReembolso({ ...base, quienCancela: "cliente", canceladoEn: inicio - 24 * H }),
    ).toEqual({ reembolsar: true, motivo: "cancela_cliente_en_plazo" });
  });
  it("cliente 1 ms después del límite → no reembolsa", () => {
    expect(
      decidirReembolso({ ...base, quienCancela: "cliente", canceladoEn: inicio - 24 * H + 1 }),
    ).toEqual({ reembolsar: false, motivo: "cancela_cliente_fuera_de_plazo" });
  });
  it("usa reembolsableHastaHoras configurado", () => {
    expect(
      decidirReembolso({
        ...base,
        reembolsableHastaHoras: 2,
        quienCancela: "cliente",
        canceladoEn: inicio - 2 * H,
      }).reembolsar,
    ).toBe(true);
  });
  it("sin pago aprobado → nada que reembolsar", () => {
    for (const estado of ["pendiente", "rechazado"] as const) {
      expect(
        decidirReembolso({
          ...base,
          pago: { estado },
          quienCancela: "negocio",
          canceladoEn: inicio - 48 * H,
        }),
      ).toEqual({ reembolsar: false, motivo: "sin_pago_aprobado" });
    }
    expect(
      decidirReembolso({ ...base, pago: null, quienCancela: "negocio", canceladoEn: inicio }),
    ).toEqual({ reembolsar: false, motivo: "sin_pago_aprobado" });
  });
  it("ya reembolsado o en curso → no-op idempotente", () => {
    for (const estado of ["reembolso_pendiente", "reembolsado"] as const) {
      expect(
        decidirReembolso({
          ...base,
          pago: { estado },
          quienCancela: "negocio",
          canceladoEn: inicio,
        }),
      ).toEqual({ reembolsar: false, motivo: "ya_reembolsado" });
    }
  });
  it("reembolso fallido se puede reintentar", () => {
    expect(
      decidirReembolso({
        ...base,
        pago: { estado: "reembolso_fallido" },
        quienCancela: "negocio",
        canceladoEn: inicio,
      }).reembolsar,
    ).toBe(true);
  });
  it("reembolso_fallido se reintenta hasta agotar los intentos; después se informa y no se reintenta", () => {
    const input = { ...base, quienCancela: "negocio" as const, canceladoEn: inicio };
    expect(
      decidirReembolso({ ...input, pago: { estado: "reembolso_fallido", intentos: 4 } }),
    ).toEqual({ reembolsar: true, motivo: "cancela_negocio" });
    expect(
      decidirReembolso({ ...input, pago: { estado: "reembolso_fallido", intentos: 5 } }),
    ).toEqual({ reembolsar: false, motivo: "reintentos_agotados" });
  });
});
