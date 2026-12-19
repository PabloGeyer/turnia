import { describe, expect, it } from "vitest";
import type { DisponibilidadInput, Franja, Profesional, Servicio } from "./index.js";

/** Buenos Aires is UTC-3 all year: local "YYYY-MM-DD" + "HH:MM" -> instant. */
export function ba(fecha: string, hora: string): Date {
  return new Date(`${fecha}T${hora}:00-03:00`);
}

export const LUN_A_SAB = [1, 2, 3, 4, 5, 6] as const;

export function franjasDe(
  desde: string,
  hasta: string,
  dias: readonly number[] = LUN_A_SAB,
): Franja[] {
  return dias.map((dia) => ({ dia: dia as Franja["dia"], desde, hasta }));
}

export const corte: Servicio = { id: "corte", duracionMin: 30 };

export function prof(id: string, extra: Partial<Profesional> = {}): Profesional {
  return { id, servicioIds: ["corte"], ...extra };
}

/** 2026-03-02 is a Monday. Base: one pro, 10-20, ahora far before. */
export function base(over: Partial<DisponibilidadInput> = {}): DisponibilidadInput {
  return {
    negocio: { franjas: franjasDe("10:00", "20:00"), anticipacionMinMin: 0 },
    servicios: [corte],
    profesionales: [prof("ana")],
    consulta: {
      servicioId: "corte",
      profesionalId: "cualquiera",
      desde: "2026-03-02",
      hasta: "2026-03-02",
      ahora: ba("2026-03-01", "09:00"),
    },
    ...over,
  };
}

export function horas(slots: { inicio: Date }[], tz = "America/Argentina/Buenos_Aires"): string[] {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return slots.map((s) => f.format(s.inicio));
}

describe("test helpers", () => {
  it("ba convierte hora local de Buenos Aires a UTC", () => {
    expect(ba("2026-03-02", "10:00").toISOString()).toBe("2026-03-02T13:00:00.000Z");
  });
});
