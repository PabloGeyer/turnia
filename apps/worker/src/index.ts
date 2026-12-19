import { CORE_PACKAGE } from "@turnia/core";
import { getHealthHost, getHealthPort, getRedisUrl } from "./config.js";
import {
  crearConexionHealth,
  crearConexionRedis,
  crearWorkerEjemplo,
  QUEUE_EJEMPLO,
} from "./ejemplo.js";
import { createHealthServer } from "./health.js";
import { crearShutdown } from "./shutdown.js";

const url = getRedisUrl();
const conexion = crearConexionRedis(url);
conexion.on("error", (err) => console.error(`redis error: ${err.message}`));
const conexionHealth = crearConexionHealth(url);
conexionHealth.on("error", () => {});

const worker = crearWorkerEjemplo(conexion);
worker.on("error", (err) => console.error(`worker error: ${err.message}`));
worker.on("failed", (job, err) => console.error(`job ${job?.id} failed: ${err.message}`));

const health = createHealthServer({
  checkRedis: async () => {
    await conexionHealth.ping();
  },
});
const host = getHealthHost();
const port = getHealthPort();
health.listen(port, host, () => {
  console.log(
    `turnia worker started (core: ${CORE_PACKAGE}, queue: ${QUEUE_EJEMPLO}, health: ${host}:${port})`,
  );
});

const shutdown = crearShutdown({
  close: async () => {
    await worker.close();
    await new Promise<void>((resolve) => health.close(() => resolve()));
    await conexionHealth.quit().catch(() => conexionHealth.disconnect());
    await conexion.quit();
  },
  forceClose: () => {
    void worker.close(true).catch(() => {});
    health.closeAllConnections();
    conexionHealth.disconnect();
    conexion.disconnect();
  },
  exit: (code) => process.exit(code),
  timeoutMs: 10_000,
});

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
