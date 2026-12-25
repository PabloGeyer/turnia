import { crearProveedoresDesdeEnv } from "@turnia/ai";
import { COLA_PAGOS, CORE_PACKAGE, encolarCrearLinkSena } from "@turnia/core";
import {
  createDb,
  marcarMensajesAtendidos,
  negocioPorPhoneNumberId,
  registrarEstadoEntrega,
  registrarMensajeEntrante,
  registrarWebhookEvento,
} from "@turnia/db";
import { crearProveedorPagosDesdeEnv } from "@turnia/pagos";
import { crearProveedorWhatsAppDesdeEnv } from "@turnia/whatsapp";
import { Queue } from "bullmq";
import { verificarArranque } from "./arranque.js";
import {
  getAlertasCodigoSecret,
  getBotDatabaseUrl,
  getBotIaTimeoutMs,
  getConfigPanel,
  getHealthHost,
  getHealthPort,
  getLimitesBot,
  getNotificationUrl,
  getPagosTokensKey,
  getPlantillasWa,
  getRedisUrl,
  getWaAppSecret,
  getWaAudioMaxBytes,
  getWaVerifyToken,
  getWebhookMaxBytes,
  getWebhookSecret,
  getWhatsappTokensKey,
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
import { crearSistemaWhatsapp } from "./whatsapp/cola.js";
import { logBot } from "./whatsapp/log.js";
import { crearManejadoresWhatsapp } from "./whatsapp/webhook.js";

// Producción: todas las variables obligatorias presentes y logins de base sin SUPERUSER/BYPASSRLS, o no se arranca.
try {
  await verificarArranque(process.env);
} catch (error) {
  console.error(
    `turnia worker: no se puede arrancar.\n${error instanceof Error ? error.message : error}`,
  );
  process.exit(1);
}

const url = getRedisUrl();
const conexion = crearConexionRedis(url);
conexion.on("error", (err) => console.error(`redis error: ${err.message}`));
const conexionHealth = crearConexionHealth(url);
conexionHealth.on("error", () => {});

const worker = crearWorkerEjemplo(conexion);
worker.on("error", (err) => console.error(`worker error: ${err.message}`));
worker.on("failed", (job, err) => console.error(`job ${job?.id} failed: ${err.message}`));

// WhatsApp (Fase 5 · T5): webhook de Meta + bot. Needs WHATSAPP_TOKENS_KEY (required in production; in
// development its absence leaves the module off, loudly). The pagos module (below) gets its notices through `avisos`.
const claveWhatsapp = getWhatsappTokensKey();
const whatsapp = (() => {
  if (!claveWhatsapp) {
    console.warn(
      "WHATSAPP_TOKENS_KEY no está configurada: el webhook y el bot de WhatsApp están DESACTIVADOS.",
    );
    return null;
  }
  const appSecret = getWaAppSecret();
  const verifyToken = getWaVerifyToken();
  if (!appSecret)
    console.warn("WA_APP_SECRET no está configurada: POST /webhooks/whatsapp responde 503.");
  if (!verifyToken)
    console.warn("WA_VERIFY_TOKEN no está configurada: GET /webhooks/whatsapp responde 403.");
  if (!process.env.WORKER_DATABASE_URL || !process.env.BOT_DATABASE_URL) {
    console.warn(
      "WORKER_DATABASE_URL o BOT_DATABASE_URL no están configuradas: se usa DATABASE_URL, que no limita los permisos de los roles turnia_worker / turnia_app (solo desarrollo).",
    );
  }
  // Fase 6: el HMAC del código de verificación del celular del dueño (obligatorio en producción: falla cerrado al arrancar).
  const secretoCodigo = getAlertasCodigoSecret();
  if (!secretoCodigo && process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test") {
    console.warn(
      "ALERTAS_CODIGO_SECRET no está configurada: la verificación del celular del dueño falla (secreto_faltante) fuera de NODE_ENV=development/test.",
    );
  }
  const wa = crearProveedorWhatsAppDesdeEnv();
  const ia = crearProveedoresDesdeEnv();
  for (const a of [...wa.advertencias, ...ia.advertencias]) console.warn(a);
  if (process.env.NODE_ENV === "production" && wa.modo !== "real") {
    // Un WhatsApp simulado en producción diría "enviado" sin mandar nada: nunca se arranca así.
    throw new Error(
      "WA_APP_ID y WA_APP_SECRET deben estar configuradas en producción (WhatsApp real)",
    );
  }
  const { db, pool } = createDb(getWorkerDatabaseUrl());
  const { db: dbApp, pool: poolApp } = createDb(getBotDatabaseUrl());
  const colaPagos = new Queue(COLA_PAGOS, { connection: conexion });
  const sistema = crearSistemaWhatsapp({
    conexion,
    deps: {
      db,
      dbApp,
      redis: conexion,
      wa: wa.proveedor,
      llm: ia.llm,
      stt: ia.stt,
      clave: claveWhatsapp,
      ahora: () => new Date(),
      log: logBot,
      plantillas: getPlantillasWa(),
      ...(secretoCodigo ? { secretoCodigo } : {}),
      panel: getConfigPanel(),
      incidente: (p) => sistema.encolarAlgoAndaMal(p),
      audioMaxBytes: getWaAudioMaxBytes(),
      limites: getLimitesBot(),
      esperaLinkMs: 6000,
      plazoIaMs: getBotIaTimeoutMs(),
      encolarLinkSena: (payload) => encolarCrearLinkSena(colaPagos, payload),
      encolarAvisoLink: (payload, retardoMs) => sistema.encolarAvisoLink(payload, retardoMs),
    },
  });
  sistema.worker.on("failed", (job, err) =>
    logBot("wa.job_fallido", { job: job?.name, motivo: err.message.slice(0, 100) }),
  );
  const manejadores = crearManejadoresWhatsapp({
    appSecret,
    verifyToken,
    ahora: () => new Date(),
    negocioDe: (phoneNumberId) => negocioPorPhoneNumberId(db, phoneNumberId),
    registrarEntrante: (input) => registrarMensajeEntrante(db, input),
    marcarAtendidos: (input) => marcarMensajesAtendidos(db, input),
    registrarEstado: (input) => registrarEstadoEntrega(db, input),
    encolar: (payload) => sistema.encolarAtender(payload),
    encolarRespuestaBoton: (payload) => sistema.encolarRespuestaRecordatorio(payload),
    log: logBot,
  });
  return { sistema, pool, poolApp, colaPagos, manejadores, modo: `${wa.modo}/${ia.modo}` };
})();
whatsapp?.sistema
  .programar()
  .catch((err: Error) => console.error(`whatsapp schedule error: ${err.message}`));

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
    ...(whatsapp ? { avisos: whatsapp.sistema.avisosDePagos } : {}),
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
  ...(whatsapp ? { whatsapp: whatsapp.manejadores } : {}),
});
const host = getHealthHost();
const port = getHealthPort();
health.listen(port, host, () => {
  console.log(
    `turnia worker started (core: ${CORE_PACKAGE}, queue: ${QUEUE_EJEMPLO}, health: ${host}:${port}, pagos: ${pagos ? `on (${pagos.modo})` : "off"}, whatsapp: ${whatsapp ? `on (${whatsapp.modo})` : "off"})`,
  );
});

const shutdown = crearShutdown({
  close: async () => {
    await worker.close();
    await whatsapp?.sistema.close();
    await whatsapp?.colaPagos.close();
    await whatsapp?.pool.end();
    await whatsapp?.poolApp.end();
    await pagos?.sistema.close();
    await pagos?.pool.end();
    await new Promise<void>((resolve) => health.close(() => resolve()));
    await conexionHealth.quit().catch(() => conexionHealth.disconnect());
    await conexion.quit();
  },
  forceClose: () => {
    void worker.close(true).catch(() => {});
    void whatsapp?.sistema.worker.close(true).catch(() => {});
    void whatsapp?.pool.end().catch(() => {});
    void whatsapp?.poolApp.end().catch(() => {});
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
