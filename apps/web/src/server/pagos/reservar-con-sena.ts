import type { PayloadCrearLinkSena } from "@turnia/core";
import {
  type NuevaReserva,
  type ReservaConSena,
  reservarConSena,
  type TenantContext,
} from "@turnia/db";
import { encolarLinkSena } from "./encolar-link";

type Db = Parameters<typeof reservarConSena>[0];

export interface DepsReservaConSena {
  reservar: (db: Db, ctx: TenantContext, input: NuevaReserva) => Promise<ReservaConSena>;
  encolar: (payload: PayloadCrearLinkSena) => Promise<void>;
  log: (evento: string, datos?: Record<string, unknown>) => void;
  /** How long to wait for the queue before giving up (ms). */
  esperaMaxMs?: number;
}

const porDefecto: DepsReservaConSena = {
  reservar: reservarConSena,
  encolar: encolarLinkSena,
  log: (evento, datos = {}) => console.warn(JSON.stringify({ evento, ...datos })),
};

/**
 * Entry point for booking a turno with seña (no production caller yet: the booking UI arrives with
 * the bot in Phase 5; `obtenerLinkSena` of `@turnia/db` is its read counterpart). The way web code books: `reservarConSena` (turno `pendiente_sena` + `pago`)
 * and, when there is a seña to pay, enqueues `crear-link-sena` so the worker creates the Mercado
 * Pago link. The booking never depends on Redis: if the queue is down or slow the turno stays
 * pending, the pago shows no link and the turno follows its normal expiry (S6); the warning only
 * carries the pago id.
 */
export async function reservarConSenaYEncolar(
  db: Db,
  ctx: TenantContext,
  input: NuevaReserva,
  deps: DepsReservaConSena = porDefecto,
): Promise<ReservaConSena> {
  const reserva = await deps.reservar(db, ctx, input);
  if (!reserva.pago) return reserva;
  const pagoId = reserva.pago.id;
  let temporizador: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      deps.encolar({ negocioId: ctx.negocioId, pagoId }),
      new Promise<never>((_, rechazar) => {
        temporizador = setTimeout(() => rechazar(new Error("timeout")), deps.esperaMaxMs ?? 3000);
      }),
    ]);
  } catch {
    deps.log("pago.link_no_encolado", { pagoId });
  } finally {
    clearTimeout(temporizador);
  }
  return reserva;
}
