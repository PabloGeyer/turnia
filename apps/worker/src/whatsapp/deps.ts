import type { ProveedorLLM, ProveedorSTT } from "@turnia/ai";
import type { PayloadCrearLinkSena } from "@turnia/core";
import type { ProveedorWhatsApp } from "@turnia/whatsapp";
import type { Redis } from "ioredis";
import type { ConfigPanel, LimitesBot, PlantillasWa } from "../config.js";
import type { WorkerDb } from "../pagos/tokens.js";
import type { LogBot } from "./log.js";

/** Qué salió mal (S7: «WhatsApp desconectado, Mercado Pago desconectado, reembolso que no se pudo hacer»). */
export type MotivoIncidente =
  | "whatsapp_desconectado"
  | "mp_desconectado"
  | "mp_token"
  | "reembolso_agotado";

export interface IncidenteDeNegocio {
  negocioId: string;
  motivo: MotivoIncidente;
  /** Qué incidente es (p. ej. el id del pago de un reembolso agotado): un aviso por referencia; sin referencia, uno por día. */
  referencia?: string | undefined;
}

export interface DepsWhatsapp {
  /** Login de `turnia_worker`: conversaciones, mensajes, cuenta de WhatsApp, pagos (sin tenant). */
  db: WorkerDb;
  /** Login de `turnia_app`: el motor de turnos como el usuario Bot del negocio, bajo RLS. */
  dbApp: WorkerDb;
  redis: Redis;
  wa: ProveedorWhatsApp;
  llm: ProveedorLLM;
  stt: ProveedorSTT;
  /** AES-256 key of the stored WhatsApp tokens (`WHATSAPP_TOKENS_KEY`). */
  clave: Uint8Array;
  ahora: () => Date;
  log: LogBot;
  plantillas: PlantillasWa;
  audioMaxBytes: number;
  limites: LimitesBot;
  /** Plazo de cada llamada al modelo o a la transcripción (ms): un proveedor colgado no traba la conversación. */
  plazoIaMs: number;
  /** Cuánto espera una reserva el link de la seña antes de decir «te lo mando en unos minutos» (ms). */
  esperaLinkMs: number;
  /** Encola `crear-link-sena` en la cola de pagos. */
  encolarLinkSena: (payload: PayloadCrearLinkSena) => Promise<void>;
  /** Fase 6: secreto del HMAC del código de verificación (`ALERTAS_CODIGO_SECRET`). Sin él se aplica `resolverSecretoCodigo` (falla cerrado). */
  secretoCodigo?: string;
  /** Fase 6: tiempos y topes del panel (`getConfigPanel`). */
  panel?: ConfigPanel;
  /**
   * Fase 6: un problema que el dueño debería saber («algo anda mal»). Encola el aviso; NUNCA debe hacer fallar a quien lo
   * llama (un envío al cliente, un cobro): quien llama ignora el rechazo.
   */
  incidente?: (p: IncidenteDeNegocio) => Promise<void>;
  /** Encola `enviar-link-sena` (cola de WhatsApp), con un retardo opcional. */
  encolarAvisoLink: (
    payload: { negocioId: string; pagoId: string },
    retardoMs?: number,
  ) => Promise<void>;
}

/** Un fallo que reintentar puede arreglar (red, límite de la API): el job reintenta con espera. */
export class FalloTransitorio extends Error {
  constructor(readonly codigo: string) {
    super(codigo);
    this.name = "FalloTransitorio";
  }
}

/** Una llamada al modelo o a la transcripción no contestó a tiempo. */
export class PlazoVencido extends Error {
  constructor() {
    super("plazo_vencido");
    this.name = "PlazoVencido";
  }
}

/** El candado de la conversación se perdió (venció o lo borraron): este turno ya no puede escribir ni enviar. */
export class CandadoPerdido extends Error {
  constructor() {
    super("candado_perdido");
    this.name = "CandadoPerdido";
  }
}

/**
 * Corre `fn` con un plazo (`ms`) y atado al `signal` del candado: si vence el plazo o se pierde el candado, la señal que
 * recibe `fn` se aborta y la promesa rechaza YA (aunque el proveedor ignore la señal y no conteste nunca). Lo que `fn` siga
 * haciendo después queda abandonado: el ejecutor de tools se niega a actuar con la señal abortada.
 */
export async function conPlazo<T>(
  ms: number,
  candado: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new PlazoVencido()), ms);
  const alPerder = () => ctl.abort(new CandadoPerdido());
  if (candado?.aborted) alPerder();
  candado?.addEventListener("abort", alPerder, { once: true });
  const abortada = new Promise<never>((_, rechazar) => {
    const rechazo = () => rechazar(ctl.signal.reason);
    if (ctl.signal.aborted) rechazo();
    else ctl.signal.addEventListener("abort", rechazo, { once: true });
  });
  const trabajo = fn(ctl.signal);
  trabajo.catch(() => {});
  try {
    return await Promise.race([trabajo, abortada]);
  } finally {
    clearTimeout(timer);
    candado?.removeEventListener("abort", alPerder);
  }
}
