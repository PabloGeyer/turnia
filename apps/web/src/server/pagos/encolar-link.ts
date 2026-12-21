import {
  COLA_PAGOS,
  type ColaMinima,
  encolarCrearLinkSena,
  type PayloadCrearLinkSena,
} from "@turnia/core";
import { Queue } from "bullmq";
import { Redis } from "ioredis";

/**
 * Producer of `crear-link-sena` (S1, S5). Only server code imports this file (it opens a Redis
 * connection); the queue name, the payload schema and the job options live in `@turnia/core`, shared
 * with the worker — the only process that can read the Mercado Pago tokens and so create the link.
 */
export function crearEncoladorLinkSena(
  crearCola: () => ColaMinima,
): (payload: PayloadCrearLinkSena) => Promise<void> {
  let cola: ColaMinima | undefined;
  return async (payload) => {
    cola ??= crearCola();
    await encolarCrearLinkSena(cola, payload);
  };
}

function colaDesdeEnv(env: Record<string, string | undefined>): ColaMinima {
  const url = env.REDIS_URL?.trim() || "redis://localhost:6379";
  const conexion = new Redis(url, { maxRetriesPerRequest: 2 });
  // A Redis outage must not crash the web process; the failure surfaces on the next `add`.
  conexion.on("error", () => {});
  return new Queue(COLA_PAGOS, { connection: conexion });
}

/** Encoder wired to the process' Redis (`REDIS_URL`, localhost in development). */
export const encolarLinkSena = crearEncoladorLinkSena(() => colaDesdeEnv(process.env));
