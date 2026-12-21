import type { NuevaReserva, ReservaConSena, TenantContext } from "@turnia/db";
import { describe, expect, it } from "vitest";
import { reservarConSenaYEncolar } from "./reservar-con-sena";

const NEGOCIO = "0b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11";
const USUARIO = "1c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";
const PAGO = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";
const ctx: TenantContext = { usuarioId: USUARIO, negocioId: NEGOCIO };
const input = {} as NuevaReserva;
const db = {} as never;

function armar(r: Partial<ReservaConSena> & { pago: ReservaConSena["pago"] }) {
  const encolados: unknown[] = [];
  const logs: { evento: string; datos?: Record<string, unknown> | undefined }[] = [];
  const reserva = { turno: { id: "t" }, ...r } as ReservaConSena;
  const deps = {
    reservar: async () => reserva,
    encolar: async (p: unknown) => {
      encolados.push(p);
    },
    log: (evento: string, datos?: Record<string, unknown>) => logs.push({ evento, datos }),
  };
  return { deps, encolados, logs, reserva };
}

describe("reservarConSenaYEncolar (S1, S5)", () => {
  it("con seña: devuelve la reserva y encola la creación del link con los ids del pago", async () => {
    const { deps, encolados, reserva } = armar({ pago: { id: PAGO } as never });
    expect(await reservarConSenaYEncolar(db, ctx, input, deps)).toBe(reserva);
    expect(encolados).toEqual([{ negocioId: NEGOCIO, pagoId: PAGO }]);
  });

  it("sin seña (turno reservado, sin pago): no encola nada", async () => {
    const { deps, encolados } = armar({ pago: null });
    await reservarConSenaYEncolar(db, ctx, input, deps);
    expect(encolados).toEqual([]);
  });

  it("si la cola falla, la reserva sigue en pie y queda un aviso sin datos del cliente", async () => {
    const { deps, logs, reserva } = armar({ pago: { id: PAGO } as never });
    deps.encolar = async () => {
      throw new Error("ECONNREFUSED redis://secreto@host");
    };
    expect(await reservarConSenaYEncolar(db, ctx, input, deps)).toBe(reserva);
    expect(logs).toEqual([{ evento: "pago.link_no_encolado", datos: { pagoId: PAGO } }]);
  });

  it("si la cola no responde a tiempo, no cuelga la reserva", async () => {
    const { deps, logs } = armar({ pago: { id: PAGO } as never });
    deps.encolar = () => new Promise(() => {});
    await reservarConSenaYEncolar(db, ctx, input, { ...deps, esperaMaxMs: 20 });
    expect(logs.map((l) => l.evento)).toEqual(["pago.link_no_encolado"]);
  });

  it("un error de la reserva (horario ocupado…) se propaga y no encola", async () => {
    const { deps, encolados } = armar({ pago: { id: PAGO } as never });
    deps.reservar = async () => {
      throw new Error("horario_ocupado");
    };
    await expect(reservarConSenaYEncolar(db, ctx, input, deps)).rejects.toThrow("horario_ocupado");
    expect(encolados).toEqual([]);
  });
});
