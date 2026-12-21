import { describe, expect, it } from "vitest";
import { PagosError } from "./estados.js";
import { estaVencido, PLAZO_SENA_MIN_POR_DEFECTO, venceEn } from "./vencimiento.js";

const T0 = 1_000_000_000_000;
const MIN = 60_000;

describe("venceEn", () => {
  it("por defecto 30 minutos (S6)", () => {
    expect(PLAZO_SENA_MIN_POR_DEFECTO).toBe(30);
    expect(venceEn(T0)).toBe(T0 + 30 * MIN);
  });
  it("plazo configurable 5–1440, bordes incluidos", () => {
    expect(venceEn(T0, 5)).toBe(T0 + 5 * MIN);
    expect(venceEn(T0, 1440)).toBe(T0 + 1440 * MIN);
  });
  it("rechaza fuera de rango, no entero o instante inválido", () => {
    expect(() => venceEn(T0, 4)).toThrow(PagosError);
    expect(() => venceEn(T0, 1441)).toThrow("entre 5 y 1440");
    expect(() => venceEn(T0, 10.5)).toThrow(PagosError);
    expect(() => venceEn(Number.NaN)).toThrow(PagosError);
  });
});

describe("estaVencido", () => {
  const turno = { estado: "pendiente_sena" as const, venceEn: T0 + 30 * MIN };
  it("un ms antes no vence; exactamente en el límite sí", () => {
    expect(estaVencido(turno, turno.venceEn - 1)).toBe(false);
    expect(estaVencido(turno, turno.venceEn)).toBe(true);
    expect(estaVencido(turno, turno.venceEn + 1)).toBe(true);
  });
  it("solo vencen los pendiente_sena", () => {
    expect(estaVencido({ estado: "reservado", venceEn: T0 }, T0 + 10 * MIN)).toBe(false);
    expect(estaVencido({ estado: "cancelado", venceEn: T0 }, T0 + 10 * MIN)).toBe(false);
  });
});
