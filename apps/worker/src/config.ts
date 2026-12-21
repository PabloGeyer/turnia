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
