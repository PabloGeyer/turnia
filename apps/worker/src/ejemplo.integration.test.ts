import { randomUUID } from "node:crypto";
import { Queue, QueueEvents } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getRedisUrl } from "./config.js";
import { crearConexionRedis, crearWorkerEjemplo } from "./ejemplo.js";

// A unique queue name per run keeps parallel/previous runs from interfering.
const queueName = `ejemplo-test-${randomUUID()}`;
const conexion = crearConexionRedis(getRedisUrl());
const queue = new Queue(queueName, { connection: conexion });
const events = new QueueEvents(queueName, { connection: crearConexionRedis(getRedisUrl()) });
const worker = crearWorkerEjemplo(conexion, queueName);

beforeAll(async () => {
  await events.waitUntilReady();
  await worker.waitUntilReady();
});

afterAll(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await events.close();
  await conexion.quit();
});

describe("cola de ejemplo", () => {
  it("procesa un job y devuelve el mensaje recibido", async () => {
    const job = await queue.add("saludo", { mensaje: "hola turnia" });

    const resultado = await job.waitUntilFinished(events, 10_000);

    expect(resultado).toEqual({ recibido: "hola turnia" });
  });

  it("falla el job si el payload no trae un mensaje de texto", async () => {
    const job = await queue.add("saludo", { mensaje: 42 } as never);

    await expect(job.waitUntilFinished(events, 10_000)).rejects.toThrow("mensaje must be a string");
  });
});
