import { type Job, Worker } from "bullmq";
import { Redis } from "ioredis";

export const QUEUE_EJEMPLO = "ejemplo";

export interface EjemploData {
  mensaje: string;
}

export interface EjemploResultado {
  recibido: string;
}

// BullMQ workers require maxRetriesPerRequest: null on their connection.
export function crearConexionRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}

// Dedicated connection for health probes: fails fast instead of queueing
// commands while Redis is unreachable.
export function crearConexionHealth(url: string): Redis {
  return new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
}

export async function procesarEjemplo(job: Job<EjemploData>): Promise<EjemploResultado> {
  const mensaje: unknown = job.data?.mensaje;
  if (typeof mensaje !== "string") {
    throw new Error("mensaje must be a string");
  }
  return { recibido: mensaje };
}

export function crearWorkerEjemplo(
  conexion: Redis,
  queueName: string = QUEUE_EJEMPLO,
): Worker<EjemploData, EjemploResultado> {
  return new Worker<EjemploData, EjemploResultado>(queueName, procesarEjemplo, {
    connection: conexion,
  });
}
