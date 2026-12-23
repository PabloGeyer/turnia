import { describe, expect, it } from "vitest";
import { formatearFechaHora as formato } from "./formato";

/** El espacio antes de «a. m.» cambia según la versión de ICU: se normaliza. */
const formatearFechaHora = (f: Date, z: string) => formato(f, z).replace(/\s/g, " ");

// Fase 6 (S9, S6): las fechas del panel se muestran en la hora local del NEGOCIO, no en la de Buenos Aires.

describe("formatearFechaHora", () => {
  const instante = new Date("2030-01-07T02:00:00Z");

  it("usa la zona horaria del negocio (Tokio, Nueva York y Buenos Aires dan horas distintas)", () => {
    expect(formatearFechaHora(instante, "Asia/Tokyo")).toBe("7 ene 2030, 11:00 a. m.");
    expect(formatearFechaHora(instante, "America/New_York")).toBe("6 ene 2030, 9:00 p. m.");
    expect(formatearFechaHora(instante, "America/Argentina/Buenos_Aires")).toBe(
      "6 ene 2030, 11:00 p. m.",
    );
  });

  it("respeta el horario de verano de la zona", () => {
    const verano = new Date("2030-07-01T12:00:00Z");
    expect(formatearFechaHora(verano, "America/New_York")).toBe("1 jul 2030, 8:00 a. m.");
    expect(formatearFechaHora(verano, "Europe/Madrid")).toBe("1 jul 2030, 2:00 p. m.");
  });

  it("una zona inválida no rompe la página: cae a la zona por defecto", () => {
    expect(formatearFechaHora(instante, "No/Existe")).toBe("6 ene 2030, 11:00 p. m.");
  });
});
