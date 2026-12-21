import { describe, expect, it } from "vitest";
import {
  COLA_PAGOS,
  encolarCrearLinkSena,
  JOB_CREAR_LINK_SENA,
  mensajeLinkSena,
  type OpcionesJobLinkSena,
  PayloadCrearLinkSena,
} from "./link-sena.js";

const NEGOCIO = "0b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11";
const PAGO = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";

describe("crear-link-sena: contrato compartido entre web y worker (S1, S5)", () => {
  it("nombra la cola y el job", () => {
    expect(COLA_PAGOS).toBe("pagos");
    expect(JOB_CREAR_LINK_SENA).toBe("crear-link-sena");
  });

  it("el payload solo lleva ids (uuid) y rechaza todo lo demás", () => {
    expect(PayloadCrearLinkSena.safeParse({ negocioId: NEGOCIO, pagoId: PAGO }).success).toBe(true);
    expect(PayloadCrearLinkSena.safeParse({ negocioId: NEGOCIO }).success).toBe(false);
    expect(PayloadCrearLinkSena.safeParse({ negocioId: "x", pagoId: PAGO }).success).toBe(false);
    expect(
      PayloadCrearLinkSena.safeParse({ negocioId: NEGOCIO, pagoId: PAGO, accessToken: "t" })
        .success,
    ).toBe(false);
  });

  it("encola con jobId estable por pago (un duplicado colapsa) y reintentos con backoff", async () => {
    const llamadas: { nombre: string; datos: unknown; opts: OpcionesJobLinkSena }[] = [];
    const cola = {
      add: async (nombre: string, datos: unknown, opts: OpcionesJobLinkSena) => {
        llamadas.push({ nombre, datos, opts });
      },
    };
    await encolarCrearLinkSena(cola, { negocioId: NEGOCIO, pagoId: PAGO });
    await encolarCrearLinkSena(cola, { negocioId: NEGOCIO, pagoId: PAGO });
    expect(llamadas).toHaveLength(2);
    expect(llamadas[0]).toMatchObject({
      nombre: "crear-link-sena",
      datos: { negocioId: NEGOCIO, pagoId: PAGO },
    });
    expect(llamadas[0]?.opts.jobId).toBe(llamadas[1]?.opts.jobId);
    expect(String(llamadas[0]?.opts.jobId)).not.toContain(":");
    expect(llamadas[0]?.opts.attempts).toBeGreaterThan(1);
    expect(llamadas[0]?.opts.backoff).toMatchObject({ type: "exponential" });
  });

  it("no encola un payload inválido", async () => {
    const cola = { add: async () => {} };
    await expect(
      encolarCrearLinkSena(cola, { negocioId: "x", pagoId: PAGO } as never),
    ).rejects.toThrow();
  });
});

describe("mensajeLinkSena (S5)", () => {
  it("arma el mensaje del ejemplo del README", () => {
    expect(mensajeLinkSena({ monto: 3000, link: "https://mpago.la/abc" })).toBe(
      "Para confirmarlo, aboná la seña de $3.000 acá: https://mpago.la/abc",
    );
  });

  it("separa los miles con punto y no usa decimales", () => {
    expect(mensajeLinkSena({ monto: 500, link: "https://x.example/p" })).toContain("de $500 acá");
    expect(mensajeLinkSena({ monto: 1250000, link: "https://x.example/p" })).toContain(
      "de $1.250.000 acá",
    );
  });

  it("rechaza montos que no son pesos enteros positivos", () => {
    for (const monto of [0, -1, 10.5, Number.NaN]) {
      expect(() => mensajeLinkSena({ monto, link: "https://x.example/p" })).toThrow();
    }
  });
});
