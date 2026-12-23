import { describe, expect, it } from "vitest";
import { AUTOCOMPLETAR_HORAS, debeAutocompletar } from "./autocompletar.js";

const H = 3_600_000;
const fin = new Date("2026-03-10T18:00:00Z");

describe("debeAutocompletar", () => {
  it("son 48 h", () => {
    expect(AUTOCOMPLETAR_HORAS).toBe(48);
  });
  it("exactamente 48 h después del fin: completar", () => {
    expect(debeAutocompletar({ estado: "reservado", fin }, new Date(fin.getTime() + 48 * H))).toBe(
      true,
    );
  });
  it("1 ms antes de las 48 h: todavía no", () => {
    expect(
      debeAutocompletar({ estado: "reservado", fin }, new Date(fin.getTime() + 48 * H - 1)),
    ).toBe(false);
  });
  it("pasadas las 48 h: sí; antes de que termine: no", () => {
    expect(debeAutocompletar({ estado: "reservado", fin }, new Date(fin.getTime() + 72 * H))).toBe(
      true,
    );
    expect(debeAutocompletar({ estado: "reservado", fin }, fin)).toBe(false);
  });
  it("solo los reservados (lo ya marcado o cancelado no se toca)", () => {
    const ahora = new Date(fin.getTime() + 100 * H);
    for (const estado of ["pendiente_sena", "cancelado", "completado", "ausente"] as const) {
      expect(debeAutocompletar({ estado, fin }, ahora)).toBe(false);
    }
  });
  it("acepta números y fechas inválidas devuelven false", () => {
    expect(
      debeAutocompletar({ estado: "reservado", fin: fin.getTime() }, fin.getTime() + 48 * H),
    ).toBe(true);
    expect(debeAutocompletar({ estado: "reservado", fin: new Date("x") }, fin)).toBe(false);
    expect(debeAutocompletar({ estado: "reservado", fin }, new Date("x"))).toBe(false);
  });
});
