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

describe("renovación del candado", () => {
  it("si Redis falla al renovar, el candado se da por perdido (la señal se aborta) en vez de seguir escribiendo", async () => {
    const clave = `test:lock:${randomUUID()}`;
    let falla = false;
    const fragil = new Proxy(redis, {
      get(t, k) {
        if (k === "eval") {
          return (...a: unknown[]) =>
            falla
              ? Promise.reject(new Error("ECONNRESET"))
              : (t.eval as (...x: unknown[]) => Promise<unknown>)(...a);
        }
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const c = await tomarCandado(fragil, clave, 150);
    expect(c).not.toBeNull();
    expect(c?.signal.aborted).toBe(false);
    falla = true;
    await new Promise((r) => setTimeout(r, 300));
    expect(c?.signal.aborted).toBe(true);
    await redis.del(clave);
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
