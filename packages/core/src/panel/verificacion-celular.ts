import { z } from "zod";

/*
 * Contrato del job "enviar el código de verificación del celular del dueño" (S6) entre `apps/web` (productor) y
 * `apps/worker` (consumidor). Viaja por la cola de WhatsApp (`COLA_WHATSAPP`, ver `bot/cola-whatsapp.ts`).
 *
 * Flujo (la base nunca ve el código en claro ni el secreto; la cola tampoco):
 *  1. Web, owner: `pedirVerificacionCelular` (@turnia/db) registra el pedido (60 s de espera, máximo 5 por 24 h) y devuelve
 *     `{ pedidoId }`. La web encola este job con `{ negocioId, pedidoId }`: SOLO ids.
 *  2. Worker: `generarVerificacionCelular` (@turnia/db) genera el código de 6 dígitos con un CSPRNG, guarda su HMAC-SHA256
 *     (secreto `ALERTAS_CODIGO_SECRET`, obligatorio en producción) y devuelve el código y el celular; el worker reclama
 *     `reclamarNotificacion({ tipo: "verificacion", clave: pedidoId })` y lo manda por el WhatsApp del negocio.
 *  3. Web, owner: `confirmarCelular` recibe el código que tipeó el dueño, lo hashea con el mismo secreto y la base compara.
 */

/** Nombre del job (en `COLA_WHATSAPP`). */
export const JOB_ENVIAR_CODIGO_VERIFICACION = "enviar-codigo-verificacion-celular";

/** Solo ids: el código, su hash y el teléfono nunca viajan por Redis. */
export const PayloadVerificacionCelular = z
  .object({ negocioId: z.uuid(), pedidoId: z.uuid() })
  .strict();
export type PayloadVerificacionCelular = z.infer<typeof PayloadVerificacionCelular>;

export interface OpcionesJobVerificacionCelular {
  jobId: string;
  attempts: number;
  backoff: { type: "exponential"; delay: number };
  removeOnComplete: { age: number; count: number };
  removeOnFail: { age: number; count: number };
}

/**
 * El jobId es estable por pedido (un encolado repetido se colapsa). Pocos reintentos: el código se genera una sola vez por pedido,
 * así que reintentar solo cubre un fallo antes de generarlo; si el envío falla después, el dueño pide otro código.
 */
export function opcionesJobVerificacionCelular(pedidoId: string): OpcionesJobVerificacionCelular {
  return {
    jobId: `verificacion-${pedidoId}`,
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail: { age: 24 * 3600, count: 1000 },
  };
}

/** Lo único que el productor necesita de una `Queue` de BullMQ. */
export interface ColaVerificacionCelular {
  add(
    nombre: string,
    datos: PayloadVerificacionCelular,
    opciones: OpcionesJobVerificacionCelular,
  ): Promise<unknown>;
}

/** Valida el payload y encola `enviar-codigo-verificacion-celular`; lanza ante un payload inválido o un error de la cola. */
export async function encolarVerificacionCelular(
  cola: ColaVerificacionCelular,
  payload: PayloadVerificacionCelular,
): Promise<void> {
  const valido = PayloadVerificacionCelular.parse(payload);
  await cola.add(
    JOB_ENVIAR_CODIGO_VERIFICACION,
    valido,
    opcionesJobVerificacionCelular(valido.pedidoId),
  );
}
