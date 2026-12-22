import { COLA_PAGOS, encolarCrearLinkSena, JOB_CREAR_LINK_SENA } from "@turnia/core";
import { type Job, Queue, UnrecoverableError, Worker } from "bullmq";
import type { Redis } from "ioredis";
import { type DepsLink, ejecutarCrearLinkSena } from "./crear-link.js";
import {
  ejecutarEncolarLinksPendientes,
  JOB_ENCOLAR_LINKS_PENDIENTES,
} from "./links-pendientes.js";
import { ejecutarProcesarPago, JOB_PROCESAR_PAGO } from "./procesar-pago.js";
import { ejecutarReconciliar, JOB_RECONCILIAR_WEBHOOKS } from "./reconciliar.js";
import {
  ejecutarReembolsos,
  ejecutarReintentos,
  JOB_REEMBOLSOS,
  JOB_REINTENTAR_REEMBOLSOS,
} from "./reembolsos.js";
import type { DepsPagos } from "./tokens.js";
import { ejecutarVencer, JOB_VENCER_PENDIENTES } from "./vencer.js";
import type { EventoPago } from "./webhook.js";

/** Same queue as the producers in the web app (`COLA_PAGOS` in `@turnia/core`). */
export const QUEUE_PAGOS = COLA_PAGOS;

export interface OpcionesSistemaPagos extends DepsPagos {
  /** `notification_url` of the payment links (`MP_NOTIFICATION_URL`). */
  notificationUrl: string;
  /** Connection with `maxRetriesPerRequest: null` (see `crearConexionRedis`). */
  conexion: Redis;
  nombreCola?: string;
  /** Attempts and base delay (exponential backoff) of `procesar-pago`. Default 6 attempts, 2 s. */
  reintentos?: { intentos: number; esperaMs: number };
  /** Period of each repeatable job, in ms. */
  intervalos?: {
    vencerMs: number;
    reembolsosMs: number;
    reintentarMs: number;
    reconciliarMs: number;
    linksPendientesMs: number;
  };
  /** Run the refund job right after a payment that must be refunded (default true). */
  dispararReembolsos?: boolean;
  concurrencia?: number;
}

export interface SistemaPagos {
  queue: Queue;
  worker: Worker;
  /** Enqueues a verified notification; the jobId is the idempotency key, so duplicates collapse. */
  encolarEvento(evento: EventoPago): Promise<void>;
  /** Registers the repeatable jobs (idempotent: upsert by id). */
  programar(): Promise<void>;
  close(opciones?: { limpiar?: boolean }): Promise<void>;
}

export function crearSistemaPagos(o: OpcionesSistemaPagos): SistemaPagos {
  const nombre = o.nombreCola ?? QUEUE_PAGOS;
  const reintentos = o.reintentos ?? { intentos: 6, esperaMs: 2000 };
  const intervalos = o.intervalos ?? {
    vencerMs: 60_000,
    reembolsosMs: 30_000,
    reintentarMs: 60_000,
    reconciliarMs: 5 * 60_000,
    linksPendientesMs: 60_000,
  };
  const dispararReembolsos = o.dispararReembolsos ?? true;
  const deps: DepsLink = {
    db: o.db,
    proveedor: o.proveedor,
    clave: o.clave,
    ahora: o.ahora,
    log: o.log,
    notificationUrl: o.notificationUrl,
    ...(o.avisos ? { avisos: o.avisos } : {}),
  };
  const queue = new Queue(nombre, { connection: o.conexion });

  async function encolarEvento(evento: EventoPago): Promise<void> {
    await queue.add(JOB_PROCESAR_PAGO, evento, {
      // Pass 0 collapses duplicate deliveries; each later pass (a redelivery of a failed event, a
      // reconciliation) needs its own id because the failed job is still in the queue's history.
      jobId: evento.intento > 0 ? `${evento.eventoId}-r${evento.intento}` : evento.eventoId,
      attempts: reintentos.intentos,
      backoff: { type: "exponential", delay: reintentos.esperaMs },
      removeOnComplete: { age: 24 * 3600, count: 5000 },
      removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
    });
  }

  async function procesar(job: Job): Promise<unknown> {
    switch (job.name) {
      case JOB_PROCESAR_PAGO: {
        const r = await ejecutarProcesarPago(deps, job);
        if (r.reembolsoDebido && dispararReembolsos) {
          await queue.add(
            JOB_REEMBOLSOS,
            {},
            { jobId: "reembolsos-inmediato", removeOnComplete: true, removeOnFail: true },
          );
        }
        return { resultado: r.resultado };
      }
      case JOB_CREAR_LINK_SENA:
        return { resultado: await ejecutarCrearLinkSena(deps, job) };
      case JOB_ENCOLAR_LINKS_PENDIENTES:
        return ejecutarEncolarLinksPendientes(deps, (payload) =>
          encolarCrearLinkSena(queue, payload),
        );
      case JOB_RECONCILIAR_WEBHOOKS:
        return ejecutarReconciliar(deps, encolarEvento);
      case JOB_VENCER_PENDIENTES:
        return ejecutarVencer(deps);
      case JOB_REEMBOLSOS:
        return ejecutarReembolsos(deps);
      case JOB_REINTENTAR_REEMBOLSOS:
        return ejecutarReintentos(deps);
      default:
        throw new UnrecoverableError("job_desconocido");
    }
  }

  const worker = new Worker(nombre, procesar, {
    connection: o.conexion,
    concurrency: o.concurrencia ?? 4,
  });
  worker.on("error", () => o.log("pago.worker_error"));

  return {
    queue,
    worker,
    encolarEvento,
    async programar() {
      const opciones = { removeOnComplete: true, removeOnFail: { count: 50 } };
      for (const [id, every] of [
        [JOB_VENCER_PENDIENTES, intervalos.vencerMs],
        [JOB_REEMBOLSOS, intervalos.reembolsosMs],
        [JOB_REINTENTAR_REEMBOLSOS, intervalos.reintentarMs],
        [JOB_RECONCILIAR_WEBHOOKS, intervalos.reconciliarMs],
        [JOB_ENCOLAR_LINKS_PENDIENTES, intervalos.linksPendientesMs],
      ] as const) {
        await queue.upsertJobScheduler(id, { every }, { name: id, data: {}, opts: opciones });
      }
    },
    async close(opciones) {
      await worker.close();
      if (opciones?.limpiar) await queue.obliterate({ force: true });
      await queue.close();
    },
  };
}
