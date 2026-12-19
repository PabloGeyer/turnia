import { CORE_PACKAGE } from "@turnia/core";
import { getHealthPort, getRedisUrl } from "./config.js";
import { crearConexionRedis, crearWorkerEjemplo, QUEUE_EJEMPLO } from "./ejemplo.js";
import { createHealthServer } from "./health.js";

const conexion = crearConexionRedis(getRedisUrl());
conexion.on("error", (err) => console.error(`redis error: ${err.message}`));

const worker = crearWorkerEjemplo(conexion);
worker.on("failed", (job, err) => console.error(`job ${job?.id} failed: ${err.message}`));

const health = createHealthServer({
  checkRedis: async () => {
    await conexion.ping();
  },
});
const port = getHealthPort();
health.listen(port, () => {
  console.log(
    `turnia worker started (core: ${CORE_PACKAGE}, queue: ${QUEUE_EJEMPLO}, health: :${port})`,
  );
});

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  console.log(`${signal} received, shutting down`);
  try {
    await worker.close();
    await new Promise<void>((resolve) => health.close(() => resolve()));
    await conexion.quit();
    process.exit(0);
  } catch (err) {
    console.error(`shutdown failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
