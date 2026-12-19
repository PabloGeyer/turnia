import { describe, expect, it } from "vitest";
import { calcularSena, SenaError, senaReembolsable } from "./sena.js";

const fija3000 = { tipo: "fija", monto: 3000 } as const;

describe("calcularSena", () => {
  it("ejemplo del README (S3): fija 3000 sobre Corte 7000 → 3000", () => {
    expect(calcularSena(7000, fija3000)).toBe(3000);
    expect(calcularSena(7000, fija3000, "heredar")).toBe(3000);
  });
  it("sin seña → 0", () => {
    expect(calcularSena(7000, { tipo: "ninguna" })).toBe(0);
  });
  it("porcentaje redondea a pesos enteros, mitad hacia arriba", () => {
    expect(calcularSena(7000, { tipo: "porcentaje", porcentaje: 30 })).toBe(2100);
    expect(calcularSena(1001, { tipo: "porcentaje", porcentaje: 50 })).toBe(501); // 500.5
    expect(calcularSena(1000, { tipo: "porcentaje", porcentaje: 33 })).toBe(330);
    expect(calcularSena(1001, { tipo: "porcentaje", porcentaje: 33 })).toBe(330); // 330.33
    expect(calcularSena(1002, { tipo: "porcentaje", porcentaje: 33 })).toBe(331); // 330.66
    expect(calcularSena(7000, { tipo: "porcentaje", porcentaje: 100 })).toBe(7000);
  });
  it("override del servicio: fija, porcentaje y ninguna reemplazan al negocio", () => {
    expect(calcularSena(7000, fija3000, { tipo: "fija", monto: 1000 })).toBe(1000);
    expect(calcularSena(7000, fija3000, { tipo: "porcentaje", porcentaje: 10 })).toBe(700);
    expect(calcularSena(7000, fija3000, { tipo: "ninguna" })).toBe(0);
    expect(calcularSena(7000, { tipo: "ninguna" }, { tipo: "fija", monto: 500 })).toBe(500);
  });
  it("fija nunca supera el precio", () => {
    expect(calcularSena(2000, fija3000)).toBe(2000);
    expect(calcularSena(3000, fija3000)).toBe(3000);
  });
  it("precio 0 → 0", () => {
    expect(calcularSena(0, fija3000)).toBe(0);
    expect(calcularSena(0, { tipo: "porcentaje", porcentaje: 50 })).toBe(0);
  });
  it("rechaza entradas inválidas", () => {
    const err = (f: () => unknown, msg: RegExp) => {
      expect(f).toThrow(SenaError);
      expect(f).toThrow(msg);
    };
    err(() => calcularSena(-1, fija3000), /precio/);
    err(() => calcularSena(10.5, fija3000), /precio/);
    err(() => calcularSena(Number.NaN, fija3000), /precio/);
    err(() => calcularSena(100, { tipo: "fija", monto: 0 }), /monto/);
    err(() => calcularSena(100, { tipo: "fija", monto: 10.5 }), /monto/);
    err(() => calcularSena(100, { tipo: "porcentaje", porcentaje: 0 }), /porcentaje/);
    err(() => calcularSena(100, { tipo: "porcentaje", porcentaje: 101 }), /porcentaje/);
    err(() => calcularSena(100, { tipo: "porcentaje", porcentaje: 12.5 }), /porcentaje/);
    err(() => calcularSena(100, fija3000, { tipo: "fija", monto: -5 }), /monto/);
    err(() => calcularSena(100, { tipo: "otra" } as never), /tipo/);
  });
});

describe("senaReembolsable", () => {
  const inicio = Date.parse("2026-03-10T15:00:00Z");
  const H = 3_600_000;
  it("exactamente 24 h antes → reembolsable", () => {
    expect(
      senaReembolsable({
        inicioTurno: inicio,
        canceladoEn: inicio - 24 * H,
        reembolsableHastaHoras: 24,
      }),
    ).toBe(true);
  });
  it("1 ms después del límite → no reembolsable", () => {
    expect(
      senaReembolsable({
        inicioTurno: inicio,
        canceladoEn: inicio - 24 * H + 1,
        reembolsableHastaHoras: 24,
      }),
    ).toBe(false);
  });
  it("mucho antes → reembolsable; durante o después del inicio → no", () => {
    expect(
      senaReembolsable({
        inicioTurno: inicio,
        canceladoEn: inicio - 72 * H,
        reembolsableHastaHoras: 24,
      }),
    ).toBe(true);
    expect(
      senaReembolsable({ inicioTurno: inicio, canceladoEn: inicio, reembolsableHastaHoras: 24 }),
    ).toBe(false);
    expect(
      senaReembolsable({
        inicioTurno: inicio,
        canceladoEn: inicio + H,
        reembolsableHastaHoras: 24,
      }),
    ).toBe(false);
  });
  it("por defecto 24 h; 0 h permite hasta el inicio inclusive", () => {
    expect(senaReembolsable({ inicioTurno: inicio, canceladoEn: inicio - 24 * H })).toBe(true);
    expect(senaReembolsable({ inicioTurno: inicio, canceladoEn: inicio - 24 * H + 1 })).toBe(false);
    expect(
      senaReembolsable({ inicioTurno: inicio, canceladoEn: inicio, reembolsableHastaHoras: 0 }),
    ).toBe(true);
    expect(
      senaReembolsable({ inicioTurno: inicio, canceladoEn: inicio + 1, reembolsableHastaHoras: 0 }),
    ).toBe(false);
  });
  it("rechaza horas inválidas", () => {
    expect(() =>
      senaReembolsable({ inicioTurno: inicio, canceladoEn: inicio, reembolsableHastaHoras: -1 }),
    ).toThrow(SenaError);
    expect(() => senaReembolsable({ inicioTurno: Number.NaN, canceladoEn: inicio })).toThrow(
      SenaError,
    );
  });
});
