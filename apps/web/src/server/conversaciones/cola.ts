import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { z } from "zod";

/*
 * CONTRATO PROVISORIO (Fase 5 · T6 → T5). `@turnia/core` todavía no define la cola de WhatsApp (la
 * superficie de T6 es solo `apps/web`), así que estas constantes viven acá. Cuando T5 fije el
 * contrato, moverlas a `@turnia/core` (como `COLA_PAGOS`/`crear-link-sena`) y alinear este archivo.
 */

/** Cola compartida entre la web (productor) y el worker (consumidor) para el envío por WhatsApp. */
export const COLA_WHATSAPP = "whatsapp";

/**
 * Envía por la Cloud API un mensaje que una persona escribió en el panel. El mensaje ya está en la
 * base (`mensaje`, autor `persona`, `estado_envio = 'pendiente'`, dentro de la ventana de 24 h):
 * el worker lo lee, lo manda con el token del negocio y lo marca (`marcarEstadoEnvio`).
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

export interface ColaMensajePersona {
  add(
    nombre: string,
    datos: PayloadEnviarMensajePersona,
    opciones: OpcionesJobMensajePersona,
  ): Promise<unknown>;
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

export function crearEncoladorMensajePersona(
  crearCola: () => ColaMensajePersona,
): (payload: PayloadEnviarMensajePersona) => Promise<void> {
  let cola: ColaMensajePersona | undefined;
  return async (payload) => {
    const valido = PayloadEnviarMensajePersona.parse(payload);
    cola ??= crearCola();
    await cola.add(JOB_ENVIAR_MENSAJE_PERSONA, valido, opcionesJobMensajePersona(valido.mensajeId));
  };
}

function colaDesdeEnv(env: Record<string, string | undefined>): ColaMensajePersona {
  const url = env.REDIS_URL?.trim() || "redis://localhost:6379";
  const conexion = new Redis(url, { maxRetriesPerRequest: 2 });
  // Una caída de Redis no debe tumbar el proceso web; el fallo aparece en el siguiente `add`.
  conexion.on("error", () => {});
  return new Queue(COLA_WHATSAPP, { connection: conexion });
}

/** Encolador conectado a Redis del proceso (`REDIS_URL`, localhost en desarrollo). */
export const encolarMensajePersona = crearEncoladorMensajePersona(() => colaDesdeEnv(process.env));
