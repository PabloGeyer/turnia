import { randomUUID } from "node:crypto";
import {
  COLA_WHATSAPP,
  JOB_ENVIAR_CODIGO_VERIFICACION,
  opcionesJobMensajePersona,
  PayloadVerificacionCelular,
} from "@turnia/core";
import { AlertasError, listarConversacionesPendientes, listarPersonasPendientes } from "@turnia/db";
import { DelayedError, type Job, Queue, UnrecoverableError, Worker } from "bullmq";
import type { Redis } from "ioredis";
import { z } from "zod";
import { CONFIG_PANEL_POR_DEFECTO } from "../config.js";
import { alertarAlgoAndaMal, barrerAlertasInmediatas, barrerResumenes } from "../panel/alertas.js";
import { ejecutarAutocompletar } from "../panel/autocompletar.js";
import { barrerRecordatorios } from "../panel/recordatorio.js";
import {
  JOB_RESPONDER_RECORDATORIO,
  PayloadResponderRecordatorio,
  responderRecordatorio,
} from "../panel/respuesta-recordatorio.js";
import { enviarCodigoVerificacion } from "../panel/verificacion.js";
import { atenderConversacion, JOB_ATENDER_CONVERSACION, PayloadAtenderSchema } from "./atender.js";
import {
  type ConCandado,
  enviarConfirmacion,
  enviarLinkSena,
  enviarMensajePersona,
  JOB_ENVIAR_CONFIRMACION,
  JOB_ENVIAR_LINK_SENA,
  JOB_ENVIAR_MENSAJE_PERSONA,
  PayloadEnviarConfirmacion,
  PayloadEnviarLinkSena,
  PayloadEnviarMensajePersona,
} from "./avisos.js";
import {
  CandadoPerdido,
  type DepsWhatsapp,
  FalloTransitorio,
  type IncidenteDeNegocio,
} from "./deps.js";
import { tomarCandado } from "./redis.js";
import type { PayloadAtender } from "./webhook.js";

/** Cola de WhatsApp (contrato compartido con `apps/web` en `@turnia/core`). */
export const QUEUE_WHATSAPP = COLA_WHATSAPP;
export const JOB_REANUDAR_PENDIENTES = "reanudar-pendientes";
/** Fase 6 · T4: barridos repetibles y avisos del panel (misma cola `whatsapp`). */
export const JOB_BARRIDO_RECORDATORIOS = "barrido-recordatorios";
export const JOB_BARRIDO_ALERTAS = "barrido-alertas";
export const JOB_BARRIDO_RESUMENES = "barrido-resumenes";
export const JOB_AUTOCOMPLETAR_TURNOS = "autocompletar-turnos";
export const JOB_ALERTA_ALGO_ANDA_MAL = "alerta-algo-anda-mal";
const PayloadAlgoAndaMal = z
  .object({
    negocioId: z.uuid(),
    motivo: z.enum(["whatsapp_desconectado", "mp_desconectado", "mp_token", "reembolso_agotado"]),
    referencia: z.string().min(1).max(100).optional(),
  })
  .strict();

const LOCK_TTL_MS = 120_000;
const DIA_MS = 86_400_000;

export interface OpcionesSistemaWhatsapp {
  conexion: Redis;
  deps: DepsWhatsapp;
  nombreCola?: string;
  /** Intentos y espera base (exponencial) de los jobs de atender; por defecto 5 y 2 s. */
  reintentos?: { intentos: number; esperaMs: number };
  /** Espera antes de reintentar cuando otro job tiene la conversación (ms, con jitter). Por defecto 1500. */
  esperaCandadoMs?: number;
  /** Vida del candado de una conversación (ms); se renueva mientras el job vive. Por defecto 120 s. */
  candadoTtlMs?: number;
  /** Cada cuánto corre la red de seguridad (ms). Por defecto 30 s. */
  barridoMs?: number;
  concurrencia?: number;
}

export interface SistemaWhatsapp {
  queue: Queue;
  worker: Worker;
  /** Un job por mensaje entrante (el `jobId` es el mensaje: una reentrega no crea otro). */
  encolarAtender(payload: PayloadAtender): Promise<void>;
  encolarAvisoLink(
    payload: { negocioId: string; pagoId: string },
    retardoMs?: number,
  ): Promise<void>;
  encolarConfirmacion(payload: { negocioId: string; turnoId: string }): Promise<void>;
  /** Fase 6: «Confirmo» / «Cancelar» del recordatorio (el `jobId` es el mensaje: una reentrega no crea otro). */
  encolarRespuestaRecordatorio(payload: PayloadResponderRecordatorio): Promise<void>;
  /** Fase 6: avisarle al dueño que algo anda mal (un aviso por incidente y por día; nunca hace fallar a quien lo pide). */
  encolarAlgoAndaMal(payload: IncidenteDeNegocio): Promise<void>;
  /** Hooks para el sistema de pagos: avisos al cliente cuando el link se crea y cuando se acredita la seña. */
  avisosDePagos: {
    linkCreado(p: { negocioId: string; pagoId: string }): Promise<void>;
    pagoConfirmado(p: { negocioId: string; turnoId: string }): Promise<void>;
    algoAndaMal(p: {
      negocioId: string;
      motivo: "mp_desconectado" | "mp_token" | "reembolso_agotado";
      referencia?: string | undefined;
    }): Promise<void>;
  };
  /** Una pasada de la red de seguridad (también corre sola cada `barridoMs`). */
  barrer(): Promise<{ conversaciones: number; personas: number }>;
  programar(): Promise<void>;
  close(opciones?: { limpiar?: boolean }): Promise<void>;
}

// Empieza con una letra: un mensaje que es solo dígitos (un teléfono) no es un código.
const CODIGO_SEGURO = /^[a-z][a-z0-9_]{0,59}$/;

/** El mensaje del error si ya es un código corto propio; si no, `error_interno`. Nunca texto del proveedor ni de la base. */
export function codigoSeguro(error: unknown): string {
  return error instanceof Error && CODIGO_SEGURO.test(error.message)
    ? error.message
    : "error_interno";
}

export function crearSistemaWhatsapp(o: OpcionesSistemaWhatsapp): SistemaWhatsapp {
  const nombre = o.nombreCola ?? QUEUE_WHATSAPP;
  const { deps } = o;
  const reintentos = o.reintentos ?? { intentos: 5, esperaMs: 2000 };
  const queue = new Queue(nombre, { connection: o.conexion });
  const retencion = {
    removeOnComplete: { age: DIA_MS / 1000, count: 5000 },
    removeOnFail: { age: (7 * DIA_MS) / 1000, count: 5000 },
  };

  async function encolarAtender(payload: PayloadAtender, jobId?: string): Promise<void> {
    await queue.add(JOB_ATENDER_CONVERSACION, payload, {
      jobId: jobId ?? `atender-${payload.mensajeId}`,
      attempts: reintentos.intentos,
      backoff: { type: "exponential", delay: reintentos.esperaMs },
      ...retencion,
    });
  }

  async function encolarAvisoLink(
    payload: { negocioId: string; pagoId: string },
    retardoMs = 0,
  ): Promise<void> {
    await queue.add(JOB_ENVIAR_LINK_SENA, payload, {
      // Sin colapsar con un job anterior ya terminado (un aviso tardío debe poder correr); la idempotencia es la `claveEnvio`.
      jobId: `enviar-link-${payload.pagoId}-${randomUUID().slice(0, 8)}`,
      attempts: 8,
      backoff: { type: "exponential", delay: reintentos.esperaMs },
      ...(retardoMs > 0 ? { delay: retardoMs } : {}),
      ...retencion,
    });
  }

  async function encolarConfirmacion(payload: {
    negocioId: string;
    turnoId: string;
  }): Promise<void> {
    await queue.add(JOB_ENVIAR_CONFIRMACION, payload, {
      jobId: `confirmacion-${payload.turnoId}-${randomUUID().slice(0, 8)}`,
      attempts: 6,
      backoff: { type: "exponential", delay: reintentos.esperaMs },
      ...retencion,
    });
  }

  async function encolarRespuestaRecordatorio(
    payload: PayloadResponderRecordatorio,
  ): Promise<void> {
    await queue.add(JOB_RESPONDER_RECORDATORIO, payload, {
      jobId: `recordatorio-resp-${payload.mensajeId}`,
      attempts: 6,
      backoff: { type: "exponential", delay: reintentos.esperaMs },
      ...retencion,
    });
  }

  async function encolarAlgoAndaMal(payload: IncidenteDeNegocio): Promise<void> {
    const dia = deps.ahora().toISOString().slice(0, 10);
    await queue.add(JOB_ALERTA_ALGO_ANDA_MAL, payload, {
      // Un job por incidente y por día UTC (los que se repiten en minutos se colapsan acá); el aviso en sí es una vez por (negocio, motivo, día local o referencia).
      jobId: `algo-mal-${payload.negocioId}-${payload.motivo}-${payload.referencia ?? "dia"}-${dia}`,
      attempts: 3,
      backoff: { type: "exponential", delay: reintentos.esperaMs },
      ...retencion,
    });
  }

  async function procesar(job: Job, token?: string): Promise<unknown> {
    const conCandado: ConCandado = async (conversacionId, fn) => {
      const candado = await tomarCandado(
        o.conexion,
        `bot:lock:${conversacionId}`,
        o.candadoTtlMs ?? LOCK_TTL_MS,
      );
      if (!candado) {
        // Otro job está con esta conversación: se reintenta en un rato SIN gastar un intento.
        const espera = (o.esperaCandadoMs ?? 1500) * (1 + Math.random());
        await job.moveToDelayed(Date.now() + espera, token);
        throw new DelayedError();
      }
      try {
        return await fn(candado.signal);
      } finally {
        await candado.liberar();
      }
    };
    const ultimoIntento = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    try {
      switch (job.name) {
        case JOB_ATENDER_CONVERSACION: {
          const p = PayloadAtenderSchema.safeParse(job.data);
          if (!p.success) throw new UnrecoverableError("payload_invalido");
          const resultado = await conCandado(p.data.conversacionId, (signal) =>
            atenderConversacion(deps, p.data, { ultimoIntento, ...(signal ? { signal } : {}) }),
          );
          return { resultado };
        }
        case JOB_ENVIAR_LINK_SENA: {
          const p = PayloadEnviarLinkSena.safeParse(job.data);
          if (!p.success) throw new UnrecoverableError("payload_invalido");
          return { resultado: await enviarLinkSena(deps, p.data, conCandado) };
        }
        case JOB_ENVIAR_CONFIRMACION: {
          const p = PayloadEnviarConfirmacion.safeParse(job.data);
          if (!p.success) throw new UnrecoverableError("payload_invalido");
          return { resultado: await enviarConfirmacion(deps, p.data, conCandado) };
        }
        case JOB_ENVIAR_MENSAJE_PERSONA: {
          const p = PayloadEnviarMensajePersona.safeParse(job.data);
          if (!p.success) throw new UnrecoverableError("payload_invalido");
          return { resultado: await enviarMensajePersona(deps, p.data, conCandado) };
        }
        case JOB_REANUDAR_PENDIENTES:
          return await barrer();
        case JOB_ENVIAR_CODIGO_VERIFICACION: {
          const p = PayloadVerificacionCelular.safeParse(job.data);
          if (!p.success) throw new UnrecoverableError("payload_invalido");
          return { resultado: await enviarCodigoVerificacion(deps, p.data) };
        }
        case JOB_BARRIDO_RECORDATORIOS:
          return await barrerRecordatorios(deps);
        case JOB_BARRIDO_ALERTAS:
          return await barrerAlertasInmediatas(deps);
        case JOB_BARRIDO_RESUMENES:
          return await barrerResumenes(deps);
        case JOB_AUTOCOMPLETAR_TURNOS:
          return await ejecutarAutocompletar(deps);
        case JOB_ALERTA_ALGO_ANDA_MAL: {
          const p = PayloadAlgoAndaMal.safeParse(job.data);
          if (!p.success) throw new UnrecoverableError("payload_invalido");
          return { resultado: await alertarAlgoAndaMal(deps, p.data) };
        }
        case JOB_RESPONDER_RECORDATORIO: {
          const p = PayloadResponderRecordatorio.safeParse(job.data);
          if (!p.success) throw new UnrecoverableError("payload_invalido");
          return { resultado: await responderRecordatorio(deps, p.data, conCandado) };
        }
        default:
          throw new UnrecoverableError("job_desconocido");
      }
    } catch (error) {
      if (error instanceof CandadoPerdido) {
        deps.log("wa.job_candado_perdido", { job: job.name });
        throw new Error(error.message);
      }
      if (error instanceof FalloTransitorio) throw new Error(error.codigo);
      if (error instanceof AlertasError) {
        // Solo el código corto (nunca el mensaje en español): `secreto_faltante` etc. no se arreglan reintentando.
        deps.log("wa.job_error", { job: job.name, codigo: error.codigo });
        throw error.codigo === "error_base"
          ? new Error(error.codigo)
          : new UnrecoverableError(error.codigo);
      }
      if (error instanceof DelayedError) throw error;
      // Nada crudo a Redis ni a los logs: un error inesperado (p. ej. de la base, con sus parámetros: teléfonos, textos)
      // se reduce a un código corto. Los códigos propios (`[a-z0-9_]`) pasan tal cual.
      const codigo = codigoSeguro(error);
      deps.log("wa.job_error", { job: job.name, codigo });
      throw error instanceof UnrecoverableError
        ? new UnrecoverableError(codigo)
        : new Error(codigo);
    }
  }

  /**
   * Red de seguridad (Redis caído al encolar, un job perdido): reencola las conversaciones con mensajes sin atender o
   * respuestas sin enviar (entre 30 s y 15 min de antigüedad) y los mensajes de personas sin enviar.
   */
  async function barrer(): Promise<{ conversaciones: number; personas: number }> {
    const ahora = deps.ahora();
    const minuto = Math.floor(ahora.getTime() / 60_000);
    const conversaciones = await listarConversacionesPendientes(deps.db, {
      ahora,
      minAntiguedadMs: 30_000,
      maxAntiguedadMs: 15 * 60_000,
      limite: 100,
    });
    for (const c of conversaciones) {
      await encolarAtender(
        { negocioId: c.negocioId, conversacionId: c.conversacionId },
        `atender-barrido-${c.conversacionId}-${minuto}`,
      ).catch(() => deps.log("wa.barrido_no_encolado", { conversacionId: c.conversacionId }));
    }
    const personas = await listarPersonasPendientes(deps.db, {
      ahora,
      minAntiguedadMs: 30_000,
      maxAntiguedadMs: 60 * 60_000,
      limite: 100,
    });
    for (const p of personas) {
      await queue
        .add(JOB_ENVIAR_MENSAJE_PERSONA, p, opcionesJobMensajePersona(p.mensajeId))
        .catch(() => deps.log("wa.barrido_no_encolado", { mensajeId: p.mensajeId }));
    }
    if (conversaciones.length + personas.length > 0) {
      deps.log("wa.barrido", { conversaciones: conversaciones.length, personas: personas.length });
    }
    return { conversaciones: conversaciones.length, personas: personas.length };
  }

  const worker = new Worker(nombre, procesar, {
    connection: o.conexion,
    concurrency: o.concurrencia ?? 5,
  });
  worker.on("error", () => deps.log("wa.worker_error"));

  return {
    queue,
    worker,
    encolarAtender: (payload) => encolarAtender(payload),
    encolarAvisoLink,
    encolarConfirmacion,
    encolarRespuestaRecordatorio,
    encolarAlgoAndaMal,
    barrer,
    avisosDePagos: {
      linkCreado: (p) => encolarAvisoLink(p),
      pagoConfirmado: (p) => encolarConfirmacion(p),
      algoAndaMal: (p) => encolarAlgoAndaMal(p),
    },
    async programar() {
      await queue.upsertJobScheduler(
        JOB_REANUDAR_PENDIENTES,
        { every: o.barridoMs ?? 30_000 },
        {
          name: JOB_REANUDAR_PENDIENTES,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: { count: 50 } },
        },
      );
      const p = deps.panel ?? CONFIG_PANEL_POR_DEFECTO;
      for (const [id, every] of [
        [JOB_BARRIDO_RECORDATORIOS, p.recordatoriosMs],
        [JOB_BARRIDO_ALERTAS, p.alertasMs],
        [JOB_BARRIDO_RESUMENES, p.resumenesMs],
        [JOB_AUTOCOMPLETAR_TURNOS, p.autocompletarMs],
      ] as const) {
        await queue.upsertJobScheduler(
          id,
          { every },
          { name: id, data: {}, opts: { removeOnComplete: true, removeOnFail: { count: 50 } } },
        );
      }
    },
    async close(opciones) {
      await worker.close();
      if (opciones?.limpiar) await queue.obliterate({ force: true });
      await queue.close();
    },
  };
}
