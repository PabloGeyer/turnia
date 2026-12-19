import { describe, expect, it } from "vitest";
import { calcularDisponibilidad, elegirProfesional } from "./index.js";
import { ba, base, horas } from "./test-helpers.test.js";

const slot = (ids: string[]) => ({
  inicio: ba("2026-03-02", "15:00"),
  fin: ba("2026-03-02", "15:30"),
  profesionalIds: ids,
});
const t = (id: string, ini: string, fin: string, fecha = "2026-03-02") => ({
  profesionalId: id,
  inicio: ba(fecha, ini),
  fin: ba(fecha, fin),
});

describe("elegirProfesional (S4)", () => {
  it("con un solo candidato lo devuelve", () => {
    expect(elegirProfesional(slot(["ana"]), [])).toBe("ana");
  });
  it("elige al de menos minutos ocupados ese día", () => {
    const ocupados = [t("ana", "10:00", "12:00"), t("beto", "10:00", "10:30")];
    expect(elegirProfesional(slot(["ana", "beto"]), ocupados)).toBe("beto");
  });
  it("empate: menor id, sin depender del orden de entrada", () => {
    expect(elegirProfesional(slot(["beto", "ana"]), [])).toBe("ana");
    expect(
      elegirProfesional(slot(["ana", "beto"]), [
        t("ana", "10:00", "10:30"),
        t("beto", "11:00", "11:30"),
      ]),
    ).toBe("ana");
  });
  it("solo cuenta turnos del mismo día local (en la zona del negocio)", () => {
    const ocupados = [t("ana", "10:00", "18:00", "2026-03-03"), t("beto", "10:00", "10:30")];
    expect(elegirProfesional(slot(["ana", "beto"]), ocupados)).toBe("ana");
    // 22:00 local (UTC-3) del día anterior cae en el día anterior
    expect(
      elegirProfesional(slot(["ana", "beto"]), [
        t("ana", "22:00", "23:30", "2026-03-01"),
        t("beto", "10:00", "10:30"),
      ]),
    ).toBe("ana");
  });
  it("slot sin profesionales falla con error claro", () => {
    expect(() => elegirProfesional(slot([]), [])).toThrow(/sin profesionales/);
  });
  it("integra con calcularDisponibilidad", () => {
    const r = base({
      profesionales: [
        { id: "ana", servicioIds: ["corte"] },
        { id: "beto", servicioIds: ["corte"] },
      ],
      turnosOcupados: [t("ana", "10:00", "11:00")],
    });
    const s = calcularDisponibilidad(r).find((x) => horas([x])[0] === "15:00");
    expect(s && elegirProfesional(s, r.turnosOcupados ?? [])).toBe("beto");
  });
});
