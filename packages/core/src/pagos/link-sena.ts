import { z } from "zod";

/** Queue shared by the web app (producer) and the worker (consumer) for everything about pagos. */
export const COLA_PAGOS = "pagos";

/** Job that creates the Mercado Pago payment link of a pending seña (S1, S5). */
export const JOB_CREAR_LINK_SENA = "crear-link-sena";

/**
 * Payload of `crear-link-sena`: only ids. The worker (the only process that can read the tokens of
 * Mercado Pago) loads amount, plazo and names from the database; nothing sensitive travels in Redis.
 */
export const PayloadCrearLinkSena = z.object({ negocioId: z.uuid(), pagoId: z.uuid() }).strict();
export type PayloadCrearLinkSena = z.infer<typeof PayloadCrearLinkSena>;

/** The only part of a BullMQ `Queue` the producer needs (so core never imports Redis or BullMQ). */
export interface ColaMinima {
  add(nombre: string, datos: PayloadCrearLinkSena, opciones: OpcionesJobLinkSena): Promise<unknown>;
}

export interface OpcionesJobLinkSena {
  jobId: string;
  attempts: number;
  backoff: { type: "exponential"; delay: number };
  removeOnComplete: { age: number; count: number };
  removeOnFail: { age: number; count: number };
}

/** The jobId is stable per pago (a duplicate enqueue collapses); retries back off from 2 s. */
export function opcionesJobLinkSena(pagoId: string): OpcionesJobLinkSena {
  return {
    jobId: `link-sena-${pagoId}`,
    attempts: 6,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 24 * 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
  };
}

/** Validates the payload and enqueues `crear-link-sena`; throws on an invalid payload or a queue error. */
export async function encolarCrearLinkSena(
  cola: ColaMinima,
  payload: PayloadCrearLinkSena,
): Promise<void> {
  const valido = PayloadCrearLinkSena.parse(payload);
  await cola.add(JOB_CREAR_LINK_SENA, valido, opcionesJobLinkSena(valido.pagoId));
}

/**
 * The message that carries the payment link (S5): "Para confirmarlo, aboná la seña de $3.000 acá:
 * <link>". Pesos are whole numbers with a dot between thousands (es-AR), formatted by hand so the
 * text does not depend on the ICU data of the runtime.
 */
export function mensajeLinkSena(i: { monto: number; link: string }): string {
  if (!Number.isSafeInteger(i.monto) || i.monto <= 0) {
    throw new RangeError("monto debe ser un entero positivo (pesos)");
  }
  const monto = String(i.monto).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `Para confirmarlo, aboná la seña de $${monto} acá: ${i.link}`;
}
