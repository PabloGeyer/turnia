import { claveDesdeEnv } from "@turnia/core";
import { WEBHOOK_PATH } from "./pagos/webhook.js";

const DEFAULT_REDIS_URL = "redis://localhost:6379";
const DEFAULT_HEALTH_PORT = 3001;

export function getRedisUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.REDIS_URL;
  if (url) return url;
  if (env.NODE_ENV === "production") {
    throw new Error("REDIS_URL must be set in production");
  }
  return DEFAULT_REDIS_URL;
}

export function getHealthPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKER_HEALTH_PORT;
  if (raw === undefined || raw === "") return DEFAULT_HEALTH_PORT;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("WORKER_HEALTH_PORT must be an integer between 1 and 65535");
  }
  return port;
}

export function getHealthHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.WORKER_HEALTH_HOST || "0.0.0.0";
}

const DEFAULT_WEBHOOK_MAX_BYTES = 64 * 1024;

/**
 * Login of the worker's Postgres connection: it must be granted `turnia_worker` (least
 * privilege, see packages/db/README.md "Pagos"). Outside production it falls back to
 * DATABASE_URL (the local migrator superuser, which bypasses those grants); production
 * never falls back.
 */
export function getWorkerDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.WORKER_DATABASE_URL;
  if (url) return url;
  if (env.NODE_ENV === "production") {
    throw new Error("WORKER_DATABASE_URL must be set in production");
  }
  return env.DATABASE_URL || "postgres://turnia:turnia@localhost:5432/turnia";
}

/** Secret of the Mercado Pago webhook (`x-signature`). Required in production; without it the endpoint fails closed. */
export function getWebhookSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = env.MP_WEBHOOK_SECRET?.trim();
  if (secret) return secret;
  if (env.NODE_ENV === "production") {
    throw new Error("MP_WEBHOOK_SECRET must be set in production");
  }
  return undefined;
}

/** AES-256 key (32 bytes, base64) for the stored Mercado Pago tokens. Required in production. */
export function getPagosTokensKey(env: NodeJS.ProcessEnv = process.env): Uint8Array | undefined {
  if (!env.PAGOS_TOKENS_KEY?.trim()) {
    if (env.NODE_ENV === "production") {
      throw new Error("PAGOS_TOKENS_KEY must be set in production");
    }
    return undefined;
  }
  return claveDesdeEnv(env.PAGOS_TOKENS_KEY);
}

export function getWebhookMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WEBHOOK_MAX_BYTES;
  if (raw === undefined || raw === "") return DEFAULT_WEBHOOK_MAX_BYTES;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
    throw new Error("WEBHOOK_MAX_BYTES must be a positive integer");
  }
  return n;
}

/**
 * Public URL Mercado Pago calls for each payment (`notification_url` of the preference). Required
 * in production and must be https; outside production it falls back to the local webhook endpoint
 * (enough for the simulated provider).
 */
export function getNotificationUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.MP_NOTIFICATION_URL?.trim();
  if (!raw) {
    if (env.NODE_ENV === "production") {
      throw new Error("MP_NOTIFICATION_URL must be set in production");
    }
    return `http://localhost:${getHealthPort(env)}${WEBHOOK_PATH}`;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("MP_NOTIFICATION_URL must be a valid URL");
  }
  if (env.NODE_ENV === "production" && url.protocol !== "https:") {
    throw new Error("MP_NOTIFICATION_URL must be an https URL in production");
  }
  if (env.NODE_ENV === "production" && !url.pathname.endsWith(WEBHOOK_PATH)) {
    throw new Error(`MP_NOTIFICATION_URL must end with ${WEBHOOK_PATH} in production`);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// WhatsApp (Fase 5 · T5)
// ---------------------------------------------------------------------------

/** App secret de Meta (`X-Hub-Signature-256`). Obligatorio en producción; sin él el POST del webhook responde 503. */
export function getWaAppSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = env.WA_APP_SECRET?.trim();
  if (secret) return secret;
  if (env.NODE_ENV === "production") {
    throw new Error("WA_APP_SECRET must be set in production");
  }
  return undefined;
}

/** Token del handshake `GET /webhooks/whatsapp`. Obligatorio en producción; sin él el handshake responde 403. */
export function getWaVerifyToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env.WA_VERIFY_TOKEN?.trim();
  if (token) return token;
  if (env.NODE_ENV === "production") {
    throw new Error("WA_VERIFY_TOKEN must be set in production");
  }
  return undefined;
}

/**
 * Clave AES-256 (32 bytes, base64) de los tokens de WhatsApp guardados en `wa_cuenta`. Es una clave PROPIA, distinta de
 * `PAGOS_TOKENS_KEY`: filtrar o rotar una no compromete a la otra. Obligatoria en producción.
 */
export function getWhatsappTokensKey(env: NodeJS.ProcessEnv = process.env): Uint8Array | undefined {
  if (!env.WHATSAPP_TOKENS_KEY?.trim()) {
    if (env.NODE_ENV === "production") {
      throw new Error("WHATSAPP_TOKENS_KEY must be set in production");
    }
    return undefined;
  }
  try {
    return claveDesdeEnv(env.WHATSAPP_TOKENS_KEY);
  } catch {
    throw new Error(
      "WHATSAPP_TOKENS_KEY debe ser una clave de 32 bytes en base64 (p. ej. `openssl rand -base64 32`)",
    );
  }
}

/**
 * Login de Postgres con `GRANT turnia_app` con el que el bot ejecuta el motor de turnos (reservar, reprogramar, cancelar,
 * leer la config) como el usuario Bot del negocio, bajo RLS. Obligatoria en producción; fuera de producción cae a
 * `DATABASE_URL` (superusuario local: no limita permisos, solo desarrollo).
 */
export function getBotDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.BOT_DATABASE_URL;
  if (url) return url;
  if (env.NODE_ENV === "production") {
    throw new Error("BOT_DATABASE_URL must be set in production");
  }
  return env.DATABASE_URL || "postgres://turnia:turnia@localhost:5432/turnia";
}

const DEFAULT_AUDIO_MAX_BYTES = 4 * 1024 * 1024;

/** Tope de bytes de un audio de cliente (se descarga entero en memoria; nunca a disco). */
export function getWaAudioMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WA_AUDIO_MAX_BYTES;
  if (raw === undefined || raw === "") return DEFAULT_AUDIO_MAX_BYTES;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1024 || n > 25 * 1024 * 1024) {
    throw new Error("WA_AUDIO_MAX_BYTES must be an integer between 1024 and 26214400");
  }
  return n;
}

export interface PlantillasWa {
  /** Plantilla aprobada del link de la seña (parámetros del cuerpo: monto, link). */
  linkSena?: string;
  /** Plantilla aprobada de turno confirmado (parámetros del cuerpo: servicio, día y hora). */
  turnoConfirmado?: string;
  /**
   * Fase 6: recordatorio del día anterior, con dos botones de respuesta rápida «Confirmo» y «Cancelar» (en ese orden).
   * Parámetros del cuerpo: servicio, día y hora, nombre del negocio.
   */
  recordatorio?: string;
  /** Fase 6: código de verificación del celular del dueño (utilidad o autenticación). Parámetro del cuerpo: el código. */
  verificacion?: string;
  /** Fase 6: alertas al dueño fuera de la ventana de 24 h. Un solo parámetro de cuerpo: el texto del aviso en una línea. */
  alertaSena?: string;
  alertaCancelado?: string;
  alertaAlgoMal?: string;
  alertaResumenDiario?: string;
  alertaResumenSemanal?: string;
  idioma: string;
}

const NOMBRE_PLANTILLA = /^[a-z0-9_]{1,512}$/;

/**
 * Plantillas aprobadas por Meta para escribirle al cliente fuera de la ventana de 24 h. Sin nombre configurado no
 * se manda nada fuera de la ventana (se loguea el motivo): nunca texto libre.
 */
export function getPlantillasWa(env: NodeJS.ProcessEnv = process.env): PlantillasWa {
  const leer = (nombre: string): string | undefined => {
    const v = env[nombre]?.trim();
    if (!v) return undefined;
    if (!NOMBRE_PLANTILLA.test(v)) {
      throw new Error(`${nombre} debe ser un nombre de plantilla de Meta (a-z, 0-9 y _)`);
    }
    return v;
  };
  const idioma = env.WA_TEMPLATE_IDIOMA?.trim() || "es_AR";
  if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(idioma)) {
    throw new Error("WA_TEMPLATE_IDIOMA debe ser un código de idioma de Meta (por ejemplo es_AR)");
  }
  const nombres = {
    linkSena: leer("WA_TEMPLATE_LINK_SENA"),
    turnoConfirmado: leer("WA_TEMPLATE_TURNO_CONFIRMADO"),
    recordatorio: leer("WA_TEMPLATE_RECORDATORIO"),
    verificacion: leer("WA_TEMPLATE_VERIFICACION"),
    alertaSena: leer("WA_TEMPLATE_ALERTA_SENA"),
    alertaCancelado: leer("WA_TEMPLATE_ALERTA_CANCELADO"),
    alertaAlgoMal: leer("WA_TEMPLATE_ALERTA_ALGO_MAL"),
    alertaResumenDiario: leer("WA_TEMPLATE_ALERTA_RESUMEN_DIARIO"),
    alertaResumenSemanal: leer("WA_TEMPLATE_ALERTA_RESUMEN_SEMANAL"),
  };
  return {
    idioma,
    ...Object.fromEntries(Object.entries(nombres).filter(([, v]) => v !== undefined)),
  };
}

export interface LimitesBot {
  /** Turnos del bot por conversación y hora; al pasarse la conversación se deriva a una persona. */
  porConversacionHora: number;
  /** Turnos del bot por negocio y hora; al pasarse los mensajes esperan (la red de seguridad los retoma). */
  porNegocioHora: number;
}

function enteroPositivo(env: NodeJS.ProcessEnv, nombre: string, defecto: number): number {
  const raw = env[nombre];
  if (raw === undefined || raw === "") return defecto;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${nombre} must be a positive integer`);
  }
  return n;
}

export function getLimitesBot(env: NodeJS.ProcessEnv = process.env): LimitesBot {
  return {
    porConversacionHora: enteroPositivo(env, "BOT_MAX_TURNOS_HORA_CONVERSACION", 20),
    porNegocioHora: enteroPositivo(env, "BOT_MAX_TURNOS_HORA_NEGOCIO", 300),
  };
}

/** Plazo (ms) de cada llamada al modelo o a la transcripción; vencido, el turno se reintenta o se deriva. Por defecto 60 s. */
export function getBotIaTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BOT_IA_TIMEOUT_MS;
  if (raw === undefined || raw === "") return 60_000;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1000 || n > 600_000) {
    throw new Error("BOT_IA_TIMEOUT_MS must be an integer between 1000 and 600000");
  }
  return n;
}

// ---------------------------------------------------------------------------
// Panel y alertas (Fase 6 · T4)
// ---------------------------------------------------------------------------

/**
 * Secreto del HMAC del código de verificación del celular del dueño (`ALERTAS_CODIGO_SECRET`, el MISMO que usa `apps/web` al
 * confirmar). Mínimo 16 caracteres. Obligatorio en producción (falla cerrado al arrancar); fuera de producción, sin él, el job del
 * código usa el secreto de desarrollo solo con `NODE_ENV` development o test y si no falla con `secreto_faltante`.
 */
export function getAlertasCodigoSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secreto = env.ALERTAS_CODIGO_SECRET?.trim();
  if (secreto) {
    if (secreto.length < 16)
      throw new Error("ALERTAS_CODIGO_SECRET debe tener al menos 16 caracteres");
    return secreto;
  }
  if (env.NODE_ENV === "production") {
    throw new Error("ALERTAS_CODIGO_SECRET must be set in production");
  }
  return undefined;
}

export interface ConfigPanel {
  /** Cada cuánto corre el barrido de recordatorios (ms). Por defecto 5 min. */
  recordatoriosMs: number;
  /** Cada cuánto corre el barrido de alertas en el momento (seña y cancelación; ms). Por defecto 30 s. */
  alertasMs: number;
  /** Cada cuánto se decide si toca algún resumen (ms). Por defecto 5 min. */
  resumenesMs: number;
  /** Cada cuánto corre el autocompletado (ms). Por defecto 5 min. */
  autocompletarMs: number;
  /** Un evento (seña, cancelación) más viejo que esto ya no se avisa: llegaría tarde y confundiría (ms). Por defecto 60 min. */
  ventanaEventosMs: number;
  /** Mensajes al dueño por negocio y hora; al pasarse se saltean (los resúmenes vuelven a intentar dentro de su gracia). */
  maxDuenoHora: number;
  /** Recordatorios por pasada del barrido. */
  maxRecordatoriosBarrido: number;
  /** Turnos por transacción del autocompletado. */
  loteAutocompletar: number;
}

export const CONFIG_PANEL_POR_DEFECTO: ConfigPanel = {
  recordatoriosMs: 5 * 60_000,
  alertasMs: 30_000,
  resumenesMs: 5 * 60_000,
  autocompletarMs: 5 * 60_000,
  ventanaEventosMs: 60 * 60_000,
  maxDuenoHora: 30,
  maxRecordatoriosBarrido: 200,
  loteAutocompletar: 200,
};

export function getConfigPanel(env: NodeJS.ProcessEnv = process.env): ConfigPanel {
  const d = CONFIG_PANEL_POR_DEFECTO;
  return {
    recordatoriosMs: enteroPositivo(env, "PANEL_RECORDATORIOS_MS", d.recordatoriosMs),
    alertasMs: enteroPositivo(env, "PANEL_ALERTAS_MS", d.alertasMs),
    resumenesMs: enteroPositivo(env, "PANEL_RESUMENES_MS", d.resumenesMs),
    autocompletarMs: enteroPositivo(env, "PANEL_AUTOCOMPLETAR_MS", d.autocompletarMs),
    ventanaEventosMs: enteroPositivo(env, "PANEL_VENTANA_EVENTOS_MS", d.ventanaEventosMs),
    maxDuenoHora: enteroPositivo(env, "PANEL_MAX_DUENO_HORA", d.maxDuenoHora),
    maxRecordatoriosBarrido: enteroPositivo(
      env,
      "PANEL_MAX_RECORDATORIOS_BARRIDO",
      d.maxRecordatoriosBarrido,
    ),
    loteAutocompletar: Math.min(
      enteroPositivo(env, "PANEL_LOTE_AUTOCOMPLETAR", d.loteAutocompletar),
      1000,
    ),
  };
}
