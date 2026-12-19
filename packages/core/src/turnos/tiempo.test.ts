import { describe, expect, it } from "vitest";
import { fechaLocalDe, inicioDelDia, localAInstante, sumarDias } from "./tiempo.js";

describe("tiempo", () => {
  it("convierte hora local a instante con DST (Madrid)", () => {
    expect(inicioDelDia("2026-01-10", "Europe/Madrid")).toBe(Date.parse("2026-01-09T23:00:00Z"));
    expect(inicioDelDia("2026-07-10", "Europe/Madrid")).toBe(Date.parse("2026-07-09T22:00:00Z"));
  });
  it("hora repetida toma la primera ocurrencia; hora inexistente se corre hacia adelante", () => {
    const rep = localAInstante(Date.UTC(2026, 9, 25, 2, 30), "Europe/Madrid");
    expect(new Date(rep.instante).toISOString()).toBe("2026-10-25T00:30:00.000Z");
    expect(rep.existe).toBe(true);
    const gap = localAInstante(Date.UTC(2026, 2, 29, 2, 30), "Europe/Madrid");
    expect(gap.existe).toBe(false);
    expect(new Date(gap.instante).toISOString()).toBe("2026-03-29T01:30:00.000Z");
  });
  it("fechaLocalDe y sumarDias", () => {
    expect(fechaLocalDe(Date.parse("2026-03-02T02:00:00Z"), "America/Argentina/Buenos_Aires")).toBe(
      "2026-03-01",
    );
    expect(sumarDias("2026-02-28", 1)).toBe("2026-03-01");
  });
});
