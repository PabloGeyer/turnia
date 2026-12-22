import type { ProveedorLLM, ProveedorSTT } from "@turnia/ai";
import type { PayloadCrearLinkSena } from "@turnia/core";
import type { ProveedorWhatsApp } from "@turnia/whatsapp";
import type { Redis } from "ioredis";
import type { LimitesBot, PlantillasWa } from "../config.js";
import type { WorkerDb } from "../pagos/tokens.js";
import type { LogBot } from "./log.js";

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
  /** Cuánto espera una reserva el link de la seña antes de decir «te lo mando en unos minutos» (ms). */
  esperaLinkMs: number;
  /** Encola `crear-link-sena` en la cola de pagos. */
  encolarLinkSena: (payload: PayloadCrearLinkSena) => Promise<void>;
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
