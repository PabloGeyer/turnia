import { describe, expect, it } from "vitest";
import { tipoDeEnvio, VENTANA_SERVICIO_MS, ventanaAbierta } from "./ventana.js";

const t0 = Date.UTC(2026, 11, 21, 12, 0, 0);
const H = 3_600_000;

describe("ventana de 24 h", () => {
  it("dura 24 horas", () => {
    expect(VENTANA_SERVICIO_MS).toBe(24 * H);
  });

  it("abierta con un mensaje reciente", () => {
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0 - H, ahora: t0 })).toBe(true);
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0, ahora: t0 })).toBe(true);
  });

  it("abierta 1 ms antes de las 24 h", () => {
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0 - 24 * H + 1, ahora: t0 })).toBe(true);
  });

  it("exactamente 24 h = cerrada", () => {
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0 - 24 * H, ahora: t0 })).toBe(false);
  });

  it("cerrada pasadas las 24 h", () => {
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0 - 24 * H - 1, ahora: t0 })).toBe(false);
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0 - 72 * H, ahora: t0 })).toBe(false);
  });

  it("acepta Date y número", () => {
    expect(ventanaAbierta({ ultimoMensajeClienteEn: new Date(t0 - H), ahora: new Date(t0) })).toBe(
      true,
    );
  });

  it("sin mensaje del cliente (nunca escribió) = cerrada", () => {
    expect(ventanaAbierta({ ultimoMensajeClienteEn: null, ahora: t0 })).toBe(false);
    expect(ventanaAbierta({ ultimoMensajeClienteEn: undefined, ahora: t0 })).toBe(false);
  });

  it("desfase de reloj: hasta 5 min en el futuro cuenta como abierta; más, cerrada", () => {
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0 + 1000, ahora: t0 })).toBe(true);
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0 + 300_000, ahora: t0 })).toBe(true);
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0 + 300_001, ahora: t0 })).toBe(false);
  });

  it("fecha inválida = cerrada (no se confía)", () => {
    expect(ventanaAbierta({ ultimoMensajeClienteEn: Number.NaN, ahora: t0 })).toBe(false);
    expect(ventanaAbierta({ ultimoMensajeClienteEn: t0, ahora: Number.NaN })).toBe(false);
  });

  it("tipoDeEnvio: texto libre dentro, plantilla fuera", () => {
    expect(tipoDeEnvio({ ultimoMensajeClienteEn: t0 - H, ahora: t0 })).toBe("texto_libre");
    expect(tipoDeEnvio({ ultimoMensajeClienteEn: t0 - 24 * H, ahora: t0 })).toBe("plantilla");
    expect(tipoDeEnvio({ ultimoMensajeClienteEn: null, ahora: t0 })).toBe("plantilla");
  });
});
