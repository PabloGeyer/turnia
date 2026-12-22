import { z } from "zod";

/*
 * Contrato de la cola de WhatsApp entre `apps/web` (productor) y `apps/worker` (consumidor): solo nombres, el esquema
 * del payload y las opciones del job. Sin Redis ni BullMQ (como `COLA_PAGOS` y `crear-link-sena`).
 */

/** Cola compartida para todo lo que sale por WhatsApp. */
export const COLA_WHATSAPP = "whatsapp";

/**
 * Envía por la Cloud API un mensaje que una persona escribió en la bandeja. El mensaje ya está guardado
 * (`mensaje`, autor `persona`, `estado_envio = 'pendiente'`, dentro de la ventana de 24 h): el worker lo lee, lo manda con
 * el token del negocio y lo marca.
 */
export const JOB_ENVIAR_MENSAJE_PERSONA = "enviar-mensaje-persona";

/** Solo ids: el texto, el teléfono del cliente y el token nunca viajan por Redis. */
export const PayloadEnviarMensajePersona = z
  .object({ negocioId: z.uuid(), mensajeId: z.uuid() })
  .strict();
export type PayloadEnviarMensajePersona = z.infer<typeof PayloadEnviarMensajePersona>;

export interface OpcionesJobMensajePersona {
  jobId: string;
  attempts: number;
  backoff: { type: "exponential"; delay: number };
  removeOnComplete: { age: number; count: number };
  removeOnFail: { age: number; count: number };
}

/** El jobId es estable por mensaje (un encolado repetido se colapsa); reintentos desde 2 s. */
export function opcionesJobMensajePersona(mensajeId: string): OpcionesJobMensajePersona {
  return {
    jobId: `persona-${mensajeId}`,
    attempts: 6,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 24 * 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
  };
}

/** Lo único que el productor necesita de una `Queue` de BullMQ. */
export interface ColaMensajePersona {
  add(
    nombre: string,
    datos: PayloadEnviarMensajePersona,
    opciones: OpcionesJobMensajePersona,
  ): Promise<unknown>;
}

/** Valida el payload y encola `enviar-mensaje-persona`; lanza ante un payload inválido o un error de la cola. */
export async function encolarMensajePersona(
  cola: ColaMensajePersona,
  payload: PayloadEnviarMensajePersona,
): Promise<void> {
  const valido = PayloadEnviarMensajePersona.parse(payload);
  await cola.add(JOB_ENVIAR_MENSAJE_PERSONA, valido, opcionesJobMensajePersona(valido.mensajeId));
}
