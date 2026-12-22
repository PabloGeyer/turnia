import { COLA_WHATSAPP, JOB_ENVIAR_MENSAJE_PERSONA } from "@turnia/core";
import { describe, expect, it } from "vitest";
import { crearEncoladorMensajePersona } from "./cola";

const NEGOCIO = "0b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11";
const MENSAJE = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";

describe("crearEncoladorMensajePersona", () => {
  it("encola enviar-mensaje-persona con solo ids y un jobId estable por mensaje", async () => {
    const llamadas: { nombre: string; datos: unknown; opts: { jobId: string } }[] = [];
    let colas = 0;
    const encolar = crearEncoladorMensajePersona(() => {
      colas++;
      return { add: async (nombre, datos, opts) => void llamadas.push({ nombre, datos, opts }) };
    });
    await encolar({ negocioId: NEGOCIO, mensajeId: MENSAJE });
    await encolar({ negocioId: NEGOCIO, mensajeId: MENSAJE });
    expect(colas).toBe(1);
    expect(COLA_WHATSAPP).toBe("whatsapp");
    expect(JOB_ENVIAR_MENSAJE_PERSONA).toBe("enviar-mensaje-persona");
    expect(llamadas[0]).toMatchObject({
      nombre: "enviar-mensaje-persona",
      datos: { negocioId: NEGOCIO, mensajeId: MENSAJE },
    });
    expect(JSON.stringify(llamadas[0]?.datos)).not.toMatch(/contenido|texto|telefono/);
    expect(llamadas[0]?.opts.jobId).toBe(llamadas[1]?.opts.jobId);
    expect(llamadas[0]?.opts.jobId).toContain(MENSAJE);
  });

  it("rechaza un payload inválido o con campos de más, sin tocar la cola", async () => {
    let n = 0;
    const encolar = crearEncoladorMensajePersona(() => ({ add: async () => void n++ }));
    await expect(encolar({ negocioId: "x", mensajeId: MENSAJE })).rejects.toThrow();
    await expect(
      encolar({ negocioId: NEGOCIO, mensajeId: MENSAJE, texto: "hola" } as never),
    ).rejects.toThrow();
    expect(n).toBe(0);
  });
});
