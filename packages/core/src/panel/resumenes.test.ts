import { describe, expect, it } from "vitest";
import {
  debeEnviarResumenDiario,
  debeEnviarResumenSemanal,
  HORAS_GRACIA_RESUMEN,
  limitesDelDia,
  momentoLocal,
} from "./resumenes.js";

const BA = "America/Argentina/Buenos_Aires";
const NY = "America/New_York";

describe("momentoLocal", () => {
  it("fecha, hora y día de la semana locales del negocio", () => {
    // 2030-01-07 (lunes) 11:30 UTC = 08:30 BA
    expect(momentoLocal(new Date("2030-01-07T11:30:00Z"), BA)).toEqual({
      fecha: "2030-01-07",
      hora: 8,
      minutos: 8 * 60 + 30,
      diaSemana: 1,
    });
    // el mismo instante, dos días distintos según la zona
    expect(momentoLocal(new Date("2030-01-07T02:00:00Z"), BA).fecha).toBe("2030-01-06");
    expect(momentoLocal(new Date("2030-01-07T02:00:00Z"), BA).diaSemana).toBe(0);
  });
});

describe("limitesDelDia", () => {
  it("medianoche local a medianoche local, con 23 h el día que se adelanta el reloj (DST)", () => {
    const l = limitesDelDia("2030-03-10", NY);
    expect(l.desde.toISOString()).toBe("2030-03-10T05:00:00.000Z");
    expect(l.hasta.toISOString()).toBe("2030-03-11T04:00:00.000Z");
  });
});

describe("debeEnviarResumenDiario", () => {
  const base = { zonaHoraria: BA, hora: 8 };
  it("antes de la hora configurada no se manda", () => {
    expect(debeEnviarResumenDiario({ ...base, ahora: new Date("2030-01-07T10:59:00Z") })).toEqual({
      enviar: false,
      motivo: "todavia_no",
    });
  });
  it("a la hora configurada (08:00 local) se manda, con la fecha local como clave", () => {
    expect(debeEnviarResumenDiario({ ...base, ahora: new Date("2030-01-07T11:00:00Z") })).toEqual({
      enviar: true,
      fecha: "2030-01-07",
    });
  });
  it("con el worker atrasado se manda hasta HORAS_GRACIA_RESUMEN después; luego ya no", () => {
    expect(HORAS_GRACIA_RESUMEN).toBe(3);
    expect(
      debeEnviarResumenDiario({ ...base, ahora: new Date("2030-01-07T13:59:00Z") }).enviar,
    ).toBe(true);
    expect(debeEnviarResumenDiario({ ...base, ahora: new Date("2030-01-07T14:00:00Z") })).toEqual({
      enviar: false,
      motivo: "muy_tarde",
    });
  });
  it("usa la hora local de la zona del negocio (Nueva York, con horario de verano)", () => {
    // 2030-07-10 08:00 NY = 12:00Z (UTC-4); en enero sería 13:00Z
    expect(
      debeEnviarResumenDiario({ zonaHoraria: NY, hora: 8, ahora: new Date("2030-07-10T12:00:00Z") })
        .enviar,
    ).toBe(true);
    expect(
      debeEnviarResumenDiario({ zonaHoraria: NY, hora: 8, ahora: new Date("2030-07-10T11:59:00Z") })
        .enviar,
    ).toBe(false);
    expect(
      debeEnviarResumenDiario({ zonaHoraria: NY, hora: 8, ahora: new Date("2030-01-10T12:59:00Z") })
        .enviar,
    ).toBe(false);
    expect(
      debeEnviarResumenDiario({ zonaHoraria: NY, hora: 8, ahora: new Date("2030-01-10T13:00:00Z") })
        .enviar,
    ).toBe(true);
  });
  it("la gracia no cruza la medianoche local", () => {
    expect(
      debeEnviarResumenDiario({
        zonaHoraria: BA,
        hora: 23,
        ahora: new Date("2030-01-08T02:59:00Z"),
      }).enviar,
    ).toBe(true);
    expect(
      debeEnviarResumenDiario({
        zonaHoraria: BA,
        hora: 23,
        ahora: new Date("2030-01-08T03:00:00Z"),
      }).enviar,
    ).toBe(false);
  });
});

describe("debeEnviarResumenSemanal", () => {
  it("solo el día de la semana configurado (0 = domingo … 6 = sábado), a su hora local", () => {
    const base = { zonaHoraria: BA, dia: 1, hora: 9 };
    // lunes 2030-01-07 09:00 BA = 12:00Z
    expect(debeEnviarResumenSemanal({ ...base, ahora: new Date("2030-01-07T12:00:00Z") })).toEqual({
      enviar: true,
      fecha: "2030-01-07",
    });
    expect(
      debeEnviarResumenSemanal({ ...base, ahora: new Date("2030-01-07T11:59:00Z") }).enviar,
    ).toBe(false);
    expect(debeEnviarResumenSemanal({ ...base, ahora: new Date("2030-01-08T12:00:00Z") })).toEqual({
      enviar: false,
      motivo: "otro_dia",
    });
    expect(debeEnviarResumenSemanal({ ...base, ahora: new Date("2030-01-07T15:00:00Z") })).toEqual({
      enviar: false,
      motivo: "muy_tarde",
    });
  });
});
