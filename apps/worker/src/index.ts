import { CORE_PACKAGE } from "@turnia/core";
import { createDb, registrarWebhookEvento } from "@turnia/db";
import { crearProveedorPagosDesdeEnv } from "@turnia/pagos";
import {
  getHealthHost,
  getHealthPort,
  getNotificationUrl,
  getPagosTokensKey,
  getRedisUrl,
  getWebhookMaxBytes,
  getWebhookSecret,
  getWorkerDatabaseUrl,
} from "./config.js";
import {
  crearConexionHealth,
  crearConexionRedis,
  crearWorkerEjemplo,
  QUEUE_EJEMPLO,
} from "./ejemplo.js";
import { createHealthServer } from "./health.js";
import { crearSistemaPagos } from "./pagos/cola.js";
import { logPagos } from "./pagos/log.js";
import { crearManejadorWebhook } from "./pagos/webhook.js";
import { crearShutdown } from "./shutdown.js";

const url = getRedisUrl();
const conexion = crearConexionRedis(url);
conexion.on("error", (err) => console.error(`redis error: ${err.message}`));
const conexionHealth = crearConexionHealth(url);
conexionHealth.on("error", () => {});

const worker = crearWorkerEjemplo(conexion);
worker.on("error", (err) => console.error(`worker error: ${err.message}`));
worker.on("failed", (job, err) => console.error(`job ${job?.id} failed: ${err.message}`));

// Pagos (Fase 4 · T5): webhook de Mercado Pago + jobs. Needs PAGOS_TOKENS_KEY (required in
// production; in development its absence leaves the payments module off, loudly).
const clavePagos = getPagosTokensKey();
const pagos = (() => {
  if (!clavePagos) {
    console.warn(
      "PAGOS_TOKENS_KEY no está configurada: el webhook y los jobs de pagos están DESACTIVADOS.",
    );
    return null;
  }
  if (!process.env.WORKER_DATABASE_URL) {
    console.warn(
      "WORKER_DATABASE_URL no está configurada: se usa DATABASE_URL, que no limita los permisos del rol turnia_worker (solo desarrollo).",
    );
  }
  const secreto = getWebhookSecret();
  if (!secreto) {
    console.warn("MP_WEBHOOK_SECRET no está configurada: POST /webhooks/mercadopago responde 503.");
  }
  const { proveedor, modo, advertencias } = crearProveedorPagosDesdeEnv();
  for (const a of advertencias) console.warn(a);
  const { db, pool } = createDb(getWorkerDatabaseUrl());
  const sistema = crearSistemaPagos({
    conexion,
    db,
    proveedor,
    clave: clavePagos,
    notificationUrl: getNotificationUrl(),
    ahora: () => new Date(),
    log: logPagos,
  });
  sistema.worker.on("failed", (job, err) =>
    logPagos("pago.job_fallido", { job: job?.name, motivo: err.message.slice(0, 100) }),
  );
  const webhook = crearManejadorWebhook({
    secret: secreto,
    ahora: () => Date.now(),
    maxBytes: getWebhookMaxBytes(),
    registrar: (e) =>
      registrarWebhookEvento(db, {
        proveedor: "mercadopago",
        eventoId: e.eventoId,
        paymentId: e.paymentId,
        userId: e.userId,
        ahora: new Date(),
      }),
    encolar: (evento) => sistema.encolarEvento(evento),
    log: logPagos,
  });
  return { sistema, pool, webhook, modo };
})();
pagos?.sistema
  .programar()
  .catch((err: Error) => console.error(`pagos schedule error: ${err.message}`));

const health = createHealthServer({
  checkRedis: async () => {
    await conexionHealth.ping();
  },
  ...(pagos ? { webhook: pagos.webhook } : {}),
});
const host = getHealthHost();
const port = getHealthPort();
health.listen(port, host, () => {
  console.log(
    `turnia worker started (core: ${CORE_PACKAGE}, queue: ${QUEUE_EJEMPLO}, health: ${host}:${port}, pagos: ${pagos ? `on (${pagos.modo})` : "off"})`,
  );
});

const shutdown = crearShutdown({
  close: async () => {
    await worker.close();
    await pagos?.sistema.close();
    await pagos?.pool.end();
    await new Promise<void>((resolve) => health.close(() => resolve()));
    await conexionHealth.quit().catch(() => conexionHealth.disconnect());
    await conexion.quit();
  },
  forceClose: () => {
    void worker.close(true).catch(() => {});
    void pagos?.sistema.worker.close(true).catch(() => {});
    void pagos?.pool.end().catch(() => {});
    health.closeAllConnections();
    conexionHealth.disconnect();
    conexion.disconnect();
  },
  exit: (code) => process.exit(code),
  timeoutMs: 10_000,
});

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
