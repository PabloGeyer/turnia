import { describe, expect, it } from "vitest";
import {
  esperaReprocesoMs,
  RECONCILIACION_PLAZO_MS,
  RECONCILIACION_TOPE_ESPERA_MS,
} from "./reconciliacion.js";

const MIN = 60_000;
const HORA = 60 * MIN;

describe("reconciliación de webhooks fallidos (S3)", () => {
  it("el plazo total es de 72 horas", () => {
    expect(RECONCILIACION_PLAZO_MS).toBe(72 * HORA);
  });

  it("la espera crece de forma exponencial desde 5 minutos y tiene tope", () => {
    expect(esperaReprocesoMs(0)).toBe(5 * MIN);
    expect(esperaReprocesoMs(1)).toBe(10 * MIN);
    expect(esperaReprocesoMs(2)).toBe(20 * MIN);
    expect(esperaReprocesoMs(3)).toBe(40 * MIN);
    expect(esperaReprocesoMs(20)).toBe(RECONCILIACION_TOPE_ESPERA_MS);
    expect(RECONCILIACION_TOPE_ESPERA_MS).toBe(6 * HORA);
    expect(esperaReprocesoMs(Number.MAX_SAFE_INTEGER)).toBe(RECONCILIACION_TOPE_ESPERA_MS);
  });

  it("nunca decrece y solo acepta enteros no negativos", () => {
    let previa = 0;
    for (let n = 0; n < 40; n++) {
      const e = esperaReprocesoMs(n);
      expect(e).toBeGreaterThanOrEqual(previa);
      previa = e;
    }
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => esperaReprocesoMs(n)).toThrow();
    }
  });

  it("los intentos caben en el plazo: unas diez pasadas antes de abandonar", () => {
    let t = 0;
    let pasadas = 0;
    while (t < RECONCILIACION_PLAZO_MS) {
      t += esperaReprocesoMs(pasadas);
      pasadas++;
    }
    expect(pasadas).toBeGreaterThanOrEqual(8);
    expect(pasadas).toBeLessThanOrEqual(20);
  });
});
