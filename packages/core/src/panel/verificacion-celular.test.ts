import { describe, expect, it } from "vitest";
import { COLA_WHATSAPP } from "../bot/cola-whatsapp.js";
import {
  encolarVerificacionCelular,
  JOB_ENVIAR_CODIGO_VERIFICACION,
  opcionesJobVerificacionCelular,
  PayloadVerificacionCelular,
} from "./verificacion-celular.js";

const NEGOCIO = "0b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11";
const PEDIDO = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";

describe("contrato del job de verificación del celular del dueño (S6)", () => {
  it("viaja por la cola de WhatsApp con un nombre fijo y un jobId estable por pedido", () => {
    expect(COLA_WHATSAPP).toBe("whatsapp");
    expect(JOB_ENVIAR_CODIGO_VERIFICACION).toBe("enviar-codigo-verificacion-celular");
    expect(opcionesJobVerificacionCelular(PEDIDO)).toMatchObject({
      jobId: `verificacion-${PEDIDO}`,
      attempts: 3,
    });
  });

  it("el payload son solo ids: ni código, ni hash, ni teléfono", () => {
    expect(
      PayloadVerificacionCelular.safeParse({ negocioId: NEGOCIO, pedidoId: PEDIDO }).success,
    ).toBe(true);
    for (const extra of [
      { codigo: "123456" },
      { hash: "a".repeat(64) },
      { celular: "+5491155550000" },
    ]) {
      expect(
        PayloadVerificacionCelular.safeParse({ negocioId: NEGOCIO, pedidoId: PEDIDO, ...extra })
          .success,
      ).toBe(false);
    }
    expect(
      PayloadVerificacionCelular.safeParse({ negocioId: NEGOCIO, pedidoId: "x" }).success,
    ).toBe(false);
  });

  it("encola con el jobId del pedido y rechaza un payload inválido sin tocar la cola", async () => {
    const llamadas: { nombre: string; datos: unknown; jobId: string }[] = [];
    const cola = {
      add: async (nombre: string, datos: unknown, o: { jobId: string }) =>
        void llamadas.push({ nombre, datos, jobId: o.jobId }),
    };
    await encolarVerificacionCelular(cola, { negocioId: NEGOCIO, pedidoId: PEDIDO });
    expect(llamadas).toEqual([
      {
        nombre: "enviar-codigo-verificacion-celular",
        datos: { negocioId: NEGOCIO, pedidoId: PEDIDO },
        jobId: `verificacion-${PEDIDO}`,
      },
    ]);
    await expect(
      encolarVerificacionCelular(cola, { negocioId: "x", pedidoId: PEDIDO }),
    ).rejects.toThrow();
    expect(llamadas).toHaveLength(1);
  });
});
