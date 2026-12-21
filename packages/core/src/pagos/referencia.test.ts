import { describe, expect, it } from "vitest";
import { parsearReferencia, referenciaExterna } from "./referencia.js";

const NEGOCIO = "0b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11";
const TURNO = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";

describe("referenciaExterna / parsearReferencia (S1)", () => {
  it("la referencia es negocio:turno y se puede parsear de vuelta", () => {
    const ref = referenciaExterna(NEGOCIO, TURNO);
    expect(ref).toBe(`${NEGOCIO}:${TURNO}`);
    expect(parsearReferencia(ref)).toEqual({ negocioId: NEGOCIO, turnoId: TURNO });
  });

  it("normaliza a minúsculas", () => {
    expect(parsearReferencia(`${NEGOCIO.toUpperCase()}:${TURNO.toUpperCase()}`)).toEqual({
      negocioId: NEGOCIO,
      turnoId: TURNO,
    });
  });

  it.each([
    null,
    undefined,
    "",
    "abc",
    `${NEGOCIO}`,
    `${NEGOCIO}:${TURNO}:extra`,
    `${NEGOCIO}:no-es-uuid`,
    `no-es-uuid:${TURNO}`,
    `:${TURNO}`,
  ])("rechaza %j", (ref) => {
    expect(parsearReferencia(ref)).toBeNull();
  });
});
