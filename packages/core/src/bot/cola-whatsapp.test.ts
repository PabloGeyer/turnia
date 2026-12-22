import { describe, expect, it } from "vitest";
import {
  COLA_WHATSAPP,
  encolarMensajePersona,
  JOB_ENVIAR_MENSAJE_PERSONA,
  opcionesJobMensajePersona,
  PayloadEnviarMensajePersona,
} from "./cola-whatsapp.js";

const NEGOCIO = "0b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11";
const MENSAJE = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";

describe("contrato de la cola de WhatsApp", () => {
  it("nombres fijos que comparten la web y el worker", () => {
    expect(COLA_WHATSAPP).toBe("whatsapp");
    expect(JOB_ENVIAR_MENSAJE_PERSONA).toBe("enviar-mensaje-persona");
    expect(opcionesJobMensajePersona(MENSAJE)).toMatchObject({
      jobId: `persona-${MENSAJE}`,
      attempts: 6,
      backoff: { type: "exponential", delay: 2000 },
    });
  });

  it("el payload son solo dos uuids (sin campos de más)", () => {
    expect(
      PayloadEnviarMensajePersona.safeParse({ negocioId: NEGOCIO, mensajeId: MENSAJE }).success,
    ).toBe(true);
    expect(
      PayloadEnviarMensajePersona.safeParse({ negocioId: NEGOCIO, mensajeId: "x" }).success,
    ).toBe(false);
    expect(
      PayloadEnviarMensajePersona.safeParse({
        negocioId: NEGOCIO,
        mensajeId: MENSAJE,
        texto: "hola",
      }).success,
    ).toBe(false);
  });

  it("encola con el jobId estable y rechaza un payload inválido sin tocar la cola", async () => {
    const llamadas: { nombre: string; jobId: string }[] = [];
    const cola = {
      add: async (nombre: string, _d: unknown, o: { jobId: string }) =>
        void llamadas.push({ nombre, jobId: o.jobId }),
    };
    await encolarMensajePersona(cola, { negocioId: NEGOCIO, mensajeId: MENSAJE });
    expect(llamadas).toEqual([{ nombre: "enviar-mensaje-persona", jobId: `persona-${MENSAJE}` }]);
    await expect(
      encolarMensajePersona(cola, { negocioId: "x", mensajeId: MENSAJE }),
    ).rejects.toThrow();
    expect(llamadas).toHaveLength(1);
  });
});
