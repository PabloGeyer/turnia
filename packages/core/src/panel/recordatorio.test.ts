import { describe, expect, it } from "vitest";
import {
  debeEnviarRecordatorio,
  MIN_HORAS_RECORDATORIO_TARDIO,
  momentoRecordatorio,
} from "./recordatorio.js";

const BA = "America/Argentina/Buenos_Aires";
const MAD = "Europe/Madrid";
const H = 3_600_000;

describe("momentoRecordatorio", () => {
  it("10:00 local del día anterior por defecto", () => {
    // turno el 10/3 a las 15:00 BA (18:00Z) → recordatorio el 9/3 a las 10:00 BA (13:00Z)
    expect(momentoRecordatorio(new Date("2026-03-10T18:00:00Z"), BA).toISOString()).toBe(
      "2026-03-09T13:00:00.000Z",
    );
  });
  it("depende solo del día local del turno, no de su hora", () => {
    // 00:30 local del 10/3 = 03:30Z; el recordatorio sigue siendo el 9/3 10:00 local
    expect(momentoRecordatorio(new Date("2026-03-10T03:30:00Z"), BA).toISOString()).toBe(
      "2026-03-09T13:00:00.000Z",
    );
    // 02:59Z del 11/3 sigue siendo 10/3 local
    expect(momentoRecordatorio(new Date("2026-03-11T02:59:00Z"), BA).toISOString()).toBe(
      "2026-03-09T13:00:00.000Z",
    );
  });
  it("hora configurable y acepta número", () => {
    expect(momentoRecordatorio(Date.parse("2026-03-10T18:00:00Z"), BA, "18:30").toISOString()).toBe(
      "2026-03-09T21:30:00.000Z",
    );
  });
  it("cruza fin de mes y DST (Madrid)", () => {
    // turno el 29/3 (cambio de hora a las 02:00) a las 09:00 local; recordatorio el 28/3 10:00 CET
    expect(momentoRecordatorio(new Date("2026-03-29T07:00:00Z"), MAD).toISOString()).toBe(
      "2026-03-28T09:00:00.000Z",
    );
    // turno el 30/3 → recordatorio el 29/3 10:00 CEST (UTC+2)
    expect(momentoRecordatorio(new Date("2026-03-30T07:00:00Z"), MAD).toISOString()).toBe(
      "2026-03-29T08:00:00.000Z",
    );
    expect(momentoRecordatorio(new Date("2026-03-01T15:00:00Z"), BA).toISOString()).toBe(
      "2026-02-28T13:00:00.000Z",
    );
  });
  it("rechaza hora o instante inválidos", () => {
    expect(() => momentoRecordatorio(new Date("2026-03-10T18:00:00Z"), BA, "25:00")).toThrow(
      "hora",
    );
    expect(() => momentoRecordatorio(new Date("nope"), BA)).toThrow("inválido");
  });
});

describe("debeEnviarRecordatorio", () => {
  const turnoInicio = new Date("2026-03-10T18:00:00Z"); // 15:00 BA
  const momento = new Date("2026-03-09T13:00:00Z");
  const base = {
    turnoInicio,
    estado: "reservado" as const,
    zonaHoraria: BA,
    reservadoEn: new Date("2026-03-01T12:00:00Z"),
  };

  it("antes del momento: esperar, informa cuándo", () => {
    const r = debeEnviarRecordatorio({ ...base, ahora: new Date(momento.getTime() - 1) });
    expect(r).toEqual({ enviar: false, motivo: "todavia_no", cuando: momento });
  });
  it("exactamente en el momento: enviar", () => {
    const r = debeEnviarRecordatorio({ ...base, ahora: momento });
    expect(r).toMatchObject({ enviar: true, motivo: "en_horario", tipo: "plantilla" });
  });
  it("tipo: texto libre si la ventana de 24 h está abierta, plantilla si no", () => {
    const abierta = debeEnviarRecordatorio({
      ...base,
      ahora: momento,
      ultimoMensajeClienteEn: new Date(momento.getTime() - 2 * H),
    });
    expect(abierta).toMatchObject({ enviar: true, tipo: "texto_libre" });
    const cerrada = debeEnviarRecordatorio({
      ...base,
      ahora: momento,
      ultimoMensajeClienteEn: new Date(momento.getTime() - 24 * H),
    });
    expect(cerrada).toMatchObject({ enviar: true, tipo: "plantilla" });
  });
  it("reservado después del momento (p. ej. la noche anterior): no se manda", () => {
    const r = debeEnviarRecordatorio({
      ...base,
      reservadoEn: new Date("2026-03-09T23:00:00Z"),
      ahora: new Date("2026-03-09T23:01:00Z"),
    });
    expect(r).toEqual({ enviar: false, motivo: "reservado_despues" });
    // exactamente en el momento también cuenta como reservado después
    expect(debeEnviarRecordatorio({ ...base, reservadoEn: momento, ahora: momento })).toEqual({
      enviar: false,
      motivo: "reservado_despues",
    });
  });
  it("atrasado (caída del worker): se manda si faltan ≥ 3 h, si no se salta", () => {
    expect(MIN_HORAS_RECORDATORIO_TARDIO).toBe(3);
    const justo = new Date(turnoInicio.getTime() - 3 * H);
    expect(debeEnviarRecordatorio({ ...base, ahora: justo })).toMatchObject({
      enviar: true,
      motivo: "atrasado",
    });
    expect(debeEnviarRecordatorio({ ...base, ahora: new Date(justo.getTime() + 1) })).toEqual({
      enviar: false,
      motivo: "demasiado_tarde",
    });
  });
  it("turno pasado o no reservado: no se manda", () => {
    expect(debeEnviarRecordatorio({ ...base, ahora: turnoInicio })).toEqual({
      enviar: false,
      motivo: "demasiado_tarde",
    });
    for (const estado of ["pendiente_sena", "cancelado", "completado", "ausente"] as const) {
      expect(debeEnviarRecordatorio({ ...base, estado, ahora: momento })).toEqual({
        enviar: false,
        motivo: "no_reservado",
      });
    }
  });
  it("umbral y hora configurables", () => {
    const r = debeEnviarRecordatorio({
      ...base,
      hora: "18:00",
      minHorasTardio: 1,
      ahora: new Date(turnoInicio.getTime() - H),
    });
    expect(r).toMatchObject({ enviar: true, motivo: "atrasado" });
  });
});
