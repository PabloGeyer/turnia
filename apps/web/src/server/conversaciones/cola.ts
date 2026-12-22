import {
  COLA_WHATSAPP,
  encolarMensajePersona as encolarEnCola,
  type PayloadEnviarMensajePersona,
} from "@turnia/core";
import { Queue } from "bullmq";
import { Redis } from "ioredis";

/*
 * Productor de `enviar-mensaje-persona` (S6). El contrato (nombre de la cola, del job, esquema del payload y opciones)
 * vive en `@turnia/core`, compartido con el worker: acá solo se abre la conexión a Redis.
 */

type Cola = Parameters<typeof encolarEnCola>[0];

export function crearEncoladorMensajePersona(
  crearCola: () => Cola,
): (payload: PayloadEnviarMensajePersona) => Promise<void> {
  let cola: Cola | undefined;
  return async (payload) => {
    cola ??= crearCola();
    await encolarEnCola(cola, payload);
  };
}

function colaDesdeEnv(env: Record<string, string | undefined>): Cola {
  const url = env.REDIS_URL?.trim() || "redis://localhost:6379";
  const conexion = new Redis(url, { maxRetriesPerRequest: 2 });
  // Una caída de Redis no debe tumbar el proceso web; el fallo aparece en el siguiente `add`.
  conexion.on("error", () => {});
  return new Queue(COLA_WHATSAPP, { connection: conexion });
}

/** Encolador conectado a Redis del proceso (`REDIS_URL`, localhost en desarrollo). */
export const encolarMensajePersona = crearEncoladorMensajePersona(() => colaDesdeEnv(process.env));
