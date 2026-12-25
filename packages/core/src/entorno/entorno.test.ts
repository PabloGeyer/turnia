import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EntornoInvalidoError,
  exigirEntornoProduccion,
  OPCIONALES,
  REQUERIDAS,
  validarEntorno,
} from "./index.js";

const clave = (n: number) => Buffer.alloc(32, n).toString("base64");

const WEB_OK: Record<string, string> = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://app_login:s3cretA@db.internal:5432/turnia",
  AUTH_DATABASE_URL: "postgres://auth_login:s3cretB@db.internal:5432/turnia",
  REDIS_URL: "redis://:s3cretC@redis.internal:6379",
  BETTER_AUTH_SECRET: "a".repeat(44),
  BETTER_AUTH_URL: "https://turnia.example.com",
  AUTH_CLIENT_IP_HEADER: "x-real-ip",
  PAGOS_TOKENS_KEY: clave(1),
  WHATSAPP_TOKENS_KEY: clave(2),
  ALERTAS_CODIGO_SECRET: "b".repeat(32),
  RESEND_API_KEY: "re_throwaway_value",
  EMAIL_FROM: "Turnia <no-reply@turnia.example.com>",
};

const WORKER_OK: Record<string, string> = {
  NODE_ENV: "production",
  REDIS_URL: "redis://:s3cretC@redis.internal:6379",
  WORKER_DATABASE_URL: "postgres://worker_login:s3cretD@db.internal:5432/turnia",
  BOT_DATABASE_URL: "postgres://bot_login:s3cretE@db.internal:5432/turnia",
  PAGOS_TOKENS_KEY: clave(1),
  WHATSAPP_TOKENS_KEY: clave(2),
  ALERTAS_CODIGO_SECRET: "b".repeat(32),
  MP_WEBHOOK_SECRET: "c".repeat(32),
  MP_NOTIFICATION_URL: "https://worker.turnia.example.com/webhooks/mercadopago",
  WA_APP_ID: "123456789",
  WA_APP_SECRET: "d".repeat(32),
  WA_VERIFY_TOKEN: "e".repeat(24),
};

const sin = (env: Record<string, string>, ...nombres: string[]) => {
  const copia = { ...env };
  for (const n of nombres) delete copia[n];
  return copia;
};

describe("exigirEntornoProduccion", () => {
  it("does nothing outside production, even with an empty environment", () => {
    for (const NODE_ENV of [undefined, "development", "test"]) {
      expect(() => exigirEntornoProduccion("web", NODE_ENV ? { NODE_ENV } : {})).not.toThrow();
      expect(() => exigirEntornoProduccion("worker", NODE_ENV ? { NODE_ENV } : {})).not.toThrow();
    }
  });

  it("accepts a complete production environment (web and worker); optional variables may be absent", () => {
    expect(() => exigirEntornoProduccion("web", WEB_OK)).not.toThrow();
    expect(() => exigirEntornoProduccion("worker", WORKER_OK)).not.toThrow();
  });

  it("with nothing configured throws ONE error listing every required name of the service", () => {
    for (const servicio of ["web", "worker"] as const) {
      let error: unknown;
      try {
        exigirEntornoProduccion(servicio, { NODE_ENV: "production" });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(EntornoInvalidoError);
      const mensaje = (error as Error).message;
      for (const nombre of REQUERIDAS[servicio]) expect(mensaje).toContain(nombre);
      for (const nombre of OPCIONALES[servicio]) expect(mensaje).not.toContain(nombre);
      expect(mensaje.split("\n").filter((l) => l.startsWith("Faltan"))).toHaveLength(1);
    }
  });

  it("lists only the missing names, and a blank value counts as missing", () => {
    expect(() =>
      exigirEntornoProduccion("web", { ...sin(WEB_OK, "REDIS_URL"), EMAIL_FROM: "   " }),
    ).toThrow(/Faltan: REDIS_URL, EMAIL_FROM/);
    const r = validarEntorno("worker", sin(WORKER_OK, "WA_VERIFY_TOKEN"));
    expect(r.faltantes).toEqual(["WA_VERIFY_TOKEN"]);
    expect(r.invalidas).toEqual([]);
  });

  it("the worker does not need web-only variables and the web does not need worker-only ones", () => {
    expect(validarEntorno("worker", WORKER_OK).faltantes).toEqual([]);
    expect(validarEntorno("web", WEB_OK).faltantes).toEqual([]);
    expect(REQUERIDAS.web).not.toContain("MP_WEBHOOK_SECRET");
    expect(REQUERIDAS.worker).not.toContain("BETTER_AUTH_SECRET");
    expect(REQUERIDAS.worker).not.toContain("DATABASE_URL");
  });

  it("reports malformed values by name with a reason, without printing the value", () => {
    const secretos = {
      PAGOS_TOKENS_KEY: "not-a-key-SENTINEL-1",
      ALERTAS_CODIGO_SECRET: "SENTINEL-2",
      BETTER_AUTH_URL: "http://turnia.example.com/SENTINEL-3",
      DATABASE_URL: "mysql://u:SENTINEL-4@h/db",
      REDIS_URL: "http://u:SENTINEL-5@h",
    };
    const env = { ...WEB_OK, ...secretos };
    let mensaje = "";
    try {
      exigirEntornoProduccion("web", env);
    } catch (e) {
      mensaje = (e as Error).message;
    }
    for (const nombre of Object.keys(secretos)) expect(mensaje).toContain(nombre);
    expect(mensaje).toMatch(/Inválidas:/);
    expect(mensaje).not.toMatch(/SENTINEL/);
    expect(mensaje).not.toContain("s3cret");
    const r = validarEntorno("web", env);
    expect(r.faltantes).toEqual([]);
    expect(r.invalidas.map((i) => i.nombre).sort()).toEqual(Object.keys(secretos).sort());
  });

  it("requires 32-byte base64 keys that differ from each other", () => {
    expect(
      validarEntorno("web", {
        ...WEB_OK,
        WHATSAPP_TOKENS_KEY: WEB_OK.PAGOS_TOKENS_KEY as string,
      }).invalidas.map((i) => i.nombre),
    ).toContain("WHATSAPP_TOKENS_KEY");
    expect(
      validarEntorno("worker", {
        ...WORKER_OK,
        PAGOS_TOKENS_KEY: Buffer.alloc(16).toString("base64"),
      }).invalidas.map((i) => i.nombre),
    ).toEqual(["PAGOS_TOKENS_KEY"]);
  });

  it("MP_NOTIFICATION_URL must be https and end in /webhooks/mercadopago; BETTER_AUTH_SECRET needs 32+ chars", () => {
    expect(
      validarEntorno("worker", {
        ...WORKER_OK,
        MP_NOTIFICATION_URL: "https://w.example.com/otra",
      }).invalidas.map((i) => i.nombre),
    ).toEqual(["MP_NOTIFICATION_URL"]);
    expect(
      validarEntorno("web", { ...WEB_OK, BETTER_AUTH_SECRET: "x".repeat(31) }).invalidas.map(
        (i) => i.nombre,
      ),
    ).toEqual(["BETTER_AUTH_SECRET"]);
  });

  it("an optional credential pair must be complete (a half-set pair would silently stay simulated)", () => {
    const r = validarEntorno("web", { ...WEB_OK, MP_CLIENT_ID: "123", GOOGLE_CLIENT_SECRET: "g" });
    expect(r.invalidas.map((i) => i.nombre).sort()).toEqual([
      "GOOGLE_CLIENT_ID",
      "MP_CLIENT_SECRET",
    ]);
    expect(
      validarEntorno("web", { ...WEB_OK, MP_CLIENT_ID: "1", MP_CLIENT_SECRET: "2" }).invalidas,
    ).toEqual([]);
  });

  it("every variable the validator knows is documented in docs/DEPLOY.md", () => {
    const docs = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../docs/DEPLOY.md"),
      "utf8",
    );
    const todas = new Set([
      ...REQUERIDAS.web,
      ...REQUERIDAS.worker,
      ...OPCIONALES.web,
      ...OPCIONALES.worker,
    ]);
    for (const nombre of todas) expect(docs, nombre).toContain(`\`${nombre}\``);
  });
});
