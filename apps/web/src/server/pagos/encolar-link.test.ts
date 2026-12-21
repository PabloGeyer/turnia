import { describe, expect, it } from "vitest";
import { crearEncoladorLinkSena } from "./encolar-link";

const NEGOCIO = "0b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11";
const PAGO = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";

describe("crearEncoladorLinkSena", () => {
  it("crea la cola compartida una sola vez y encola crear-link-sena con jobId estable", async () => {
    const creadas: string[] = [];
    const llamadas: { nombre: string; datos: unknown; opts: { jobId: string } }[] = [];
    const encolar = crearEncoladorLinkSena(() => {
      creadas.push("cola");
      return {
        add: async (nombre, datos, opts) => {
          llamadas.push({ nombre, datos, opts });
        },
      };
    });
    await encolar({ negocioId: NEGOCIO, pagoId: PAGO });
    await encolar({ negocioId: NEGOCIO, pagoId: PAGO });
    expect(creadas).toHaveLength(1);
    expect(llamadas).toHaveLength(2);
    expect(llamadas[0]).toMatchObject({
      nombre: "crear-link-sena",
      datos: { negocioId: NEGOCIO, pagoId: PAGO },
    });
    expect(llamadas[0]?.opts.jobId).toBe(llamadas[1]?.opts.jobId);
  });

  it("rechaza un payload inválido sin tocar la cola", async () => {
    let llamadas = 0;
    const encolar = crearEncoladorLinkSena(() => ({
      add: async () => {
        llamadas++;
      },
    }));
    await expect(encolar({ negocioId: "x", pagoId: PAGO })).rejects.toThrow();
    expect(llamadas).toBe(0);
  });
});
