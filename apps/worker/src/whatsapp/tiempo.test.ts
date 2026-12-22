import { describe, expect, it } from "vitest";
import { aLocalIso, deLocalIso, diaYHora, pesos } from "./tiempo.js";

const BA = "America/Argentina/Buenos_Aires";

describe("hora local del negocio", () => {
  it("ida y vuelta entre instante y AAAA-MM-DDTHH:MM local", () => {
    const i = new Date("2030-01-11T18:30:00Z");
    expect(aLocalIso(i, BA)).toBe("2030-01-11T15:30");
    expect(deLocalIso("2030-01-11T15:30", BA)).toEqual({ instante: i, existe: true });
  });

  it("respeta el horario de verano de otras zonas y avisa de una hora que no existe", () => {
    expect(deLocalIso("2030-07-01T10:00", "Europe/Madrid").instante.toISOString()).toBe(
      "2030-07-01T08:00:00.000Z",
    );
    const hueco = deLocalIso("2030-03-31T02:30", "Europe/Madrid");
    expect(hueco.existe).toBe(false);
  });

  it("rechaza formas inválidas", () => {
    expect(() => deLocalIso("2030-01-11 15:30", BA)).toThrow();
  });
});

describe("textos para el cliente", () => {
  it("«viernes 15:30»; con más de 6 días de anticipación suma la fecha", () => {
    const ahora = new Date("2030-01-06T15:00:00Z");
    expect(diaYHora(new Date("2030-01-11T18:30:00Z"), ahora, BA)).toBe("viernes 15:30");
    expect(diaYHora(new Date("2030-01-18T18:30:00Z"), ahora, BA)).toBe("viernes 18/01 15:30");
  });

  it("pesos con punto de miles", () => {
    expect(pesos(3000)).toBe("$3.000");
    expect(pesos(1234567)).toBe("$1.234.567");
    expect(pesos(900)).toBe("$900");
  });
});
