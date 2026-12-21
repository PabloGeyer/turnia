import { describe, expect, it } from "vitest";
import {
  crearLimitadorMemoria,
  crearLimitadorRedis,
  LIMITE_POR_DEFECTO,
  limitePorMinutoDesdeEnv,
  type RedisMinimo,
} from "./rate-limit";

describe("limitePorMinutoDesdeEnv", () => {
  it("usa 10 por defecto y respeta ASISTENTE_RATE_LIMIT_POR_MINUTO", () => {
    expect(LIMITE_POR_DEFECTO).toBe(10);
    expect(limitePorMinutoDesdeEnv({})).toBe(10);
    expect(limitePorMinutoDesdeEnv({ ASISTENTE_RATE_LIMIT_POR_MINUTO: "3" })).toBe(3);
  });
  it("ignora valores inválidos", () => {
    for (const v of ["0", "-2", "abc", "1.5", "", "99999999"]) {
      expect(limitePorMinutoDesdeEnv({ ASISTENTE_RATE_LIMIT_POR_MINUTO: v })).toBe(10);
    }
  });
});

describe("crearLimitadorMemoria", () => {
  it("permite `max` pedidos por ventana y rechaza el siguiente con el tiempo de espera", async () => {
    const t = 1_000_000;
    const l = crearLimitadorMemoria({ max: 10, ventanaMs: 60_000, ahora: () => t });
    for (let i = 0; i < 10; i++) expect((await l.consumir("u1")).permitido).toBe(true);
    const r = await l.consumir("u1");
    expect(r.permitido).toBe(false);
    expect(r.reintentarEnSeg).toBeGreaterThan(0);
    expect(r.reintentarEnSeg).toBeLessThanOrEqual(60);
  });
  it("no afecta a otros usuarios", async () => {
    const l = crearLimitadorMemoria({ max: 1, ventanaMs: 60_000, ahora: () => 0 });
    expect((await l.consumir("a")).permitido).toBe(true);
    expect((await l.consumir("a")).permitido).toBe(false);
    expect((await l.consumir("b")).permitido).toBe(true);
  });
  it("la ventana se reinicia", async () => {
    let t = 0;
    const l = crearLimitadorMemoria({ max: 1, ventanaMs: 60_000, ahora: () => t });
    expect((await l.consumir("a")).permitido).toBe(true);
    t = 59_999;
    expect((await l.consumir("a")).permitido).toBe(false);
    t = 60_000;
    expect((await l.consumir("a")).permitido).toBe(true);
  });
});

function redisFalso(): RedisMinimo & { claves: Map<string, number>; ttls: Map<string, number> } {
  const claves = new Map<string, number>();
  const ttls = new Map<string, number>();
  return {
    claves,
    ttls,
    async incr(k) {
      claves.set(k, (claves.get(k) ?? 0) + 1);
      return claves.get(k) as number;
    },
    async expire(k, s) {
      ttls.set(k, s);
      return 1;
    },
    async ttl(k) {
      return ttls.get(k) ?? -1;
    },
  };
}

describe("crearLimitadorRedis", () => {
  it("cuenta por usuario con TTL de la ventana", async () => {
    const redis = redisFalso();
    const l = crearLimitadorRedis(
      redis,
      { max: 2, ventanaSeg: 60 },
      crearLimitadorMemoria({ max: 1, ventanaMs: 1 }),
    );
    expect((await l.consumir("u1")).permitido).toBe(true);
    expect((await l.consumir("u1")).permitido).toBe(true);
    const r = await l.consumir("u1");
    expect(r).toMatchObject({ permitido: false, reintentarEnSeg: 60 });
    expect((await l.consumir("u2")).permitido).toBe(true);
    expect([...redis.ttls.values()]).toEqual([60, 60]);
  });
  it("si Redis falla cae al limitador en memoria (nunca deja pasar sin límite)", async () => {
    const roto: RedisMinimo = {
      incr: async () => {
        throw new Error("ECONNREFUSED");
      },
      expire: async () => 1,
      ttl: async () => 1,
    };
    const l = crearLimitadorRedis(
      roto,
      { max: 1, ventanaSeg: 60 },
      crearLimitadorMemoria({ max: 1, ventanaMs: 60_000, ahora: () => 0 }),
    );
    expect((await l.consumir("u")).permitido).toBe(true);
    expect((await l.consumir("u")).permitido).toBe(false);
  });
});
