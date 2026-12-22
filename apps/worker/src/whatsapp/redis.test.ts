import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { getRedisUrl } from "../config.js";
import { crearConexionRedis } from "../ejemplo.js";
import { dentroDelLimite, tomarCandado } from "./redis.js";

const redis = crearConexionRedis(getRedisUrl());
afterAll(async () => {
  await redis.quit();
});

describe("candado por clave", () => {
  it("lo toma uno solo, solo el dueño lo libera y después otro puede tomarlo", async () => {
    const clave = `test:lock:${randomUUID()}`;
    const a = await tomarCandado(redis, clave, 5000);
    expect(a).not.toBeNull();
    expect(await tomarCandado(redis, clave, 5000)).toBeNull();
    await a?.liberar();
    const b = await tomarCandado(redis, clave, 5000);
    expect(b).not.toBeNull();
    // Liberar dos veces (o con un candado ya vencido) no libera el del siguiente dueño.
    await a?.liberar();
    expect(await tomarCandado(redis, clave, 5000)).toBeNull();
    await b?.liberar();
  });

  it("vence solo si el dueño muere (sin renovarse)", async () => {
    const clave = `test:lock:${randomUUID()}`;
    await redis.set(clave, "otro-dueño", "PX", 50);
    await new Promise((r) => setTimeout(r, 120));
    const c = await tomarCandado(redis, clave, 5000);
    expect(c).not.toBeNull();
    await c?.liberar();
  });
});

describe("límite por ventana", () => {
  it("deja pasar hasta el máximo y corta lo que sigue", async () => {
    const clave = `test:lim:${randomUUID()}`;
    const r = [] as boolean[];
    for (let i = 0; i < 4; i++) r.push(await dentroDelLimite(redis, clave, 3, 60));
    expect(r).toEqual([true, true, true, false]);
    await redis.del(clave);
  });
});
