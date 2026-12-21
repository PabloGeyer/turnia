import { describe, expect, it } from "vitest";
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

describe("getRedisUrl", () => {
  it("usa REDIS_URL cuando está definida", () => {
    expect(getRedisUrl({ REDIS_URL: "redis://h:1" })).toBe("redis://h:1");
  });
  it("usa localhost fuera de producción", () => {
    expect(getRedisUrl({})).toBe("redis://localhost:6379");
    expect(getRedisUrl({ NODE_ENV: "test" })).toBe("redis://localhost:6379");
  });
  it("falla en producción sin REDIS_URL", () => {
    expect(() => getRedisUrl({ NODE_ENV: "production" })).toThrow(
      "REDIS_URL must be set in production",
    );
  });
  it("acepta REDIS_URL en producción", () => {
    expect(getRedisUrl({ NODE_ENV: "production", REDIS_URL: "redis://r:6379" })).toBe(
      "redis://r:6379",
    );
  });
});

describe("getHealthPort", () => {
  it("usa 3001 por defecto", () => {
    expect(getHealthPort({})).toBe(3001);
  });
  it("lee WORKER_HEALTH_PORT", () => {
    expect(getHealthPort({ WORKER_HEALTH_PORT: "4010" })).toBe(4010);
  });
  it.each(["abc", "3.5", "0", "65536", "-1", "80x"])("rechaza %s", (v) => {
    expect(() => getHealthPort({ WORKER_HEALTH_PORT: v })).toThrow(
      "WORKER_HEALTH_PORT must be an integer between 1 and 65535",
    );
  });
});

describe("getHealthHost", () => {
  it("usa 0.0.0.0 por defecto y respeta WORKER_HEALTH_HOST", () => {
    expect(getHealthHost({})).toBe("0.0.0.0");
    expect(getHealthHost({ WORKER_HEALTH_HOST: "127.0.0.1" })).toBe("127.0.0.1");
  });
});

describe("configuración de pagos (Fase 4)", () => {
  it("WORKER_DATABASE_URL tiene prioridad", () => {
    expect(
      getWorkerDatabaseUrl({ WORKER_DATABASE_URL: "postgres://w", DATABASE_URL: "postgres://d" }),
    ).toBe("postgres://w");
  });

  it("fuera de producción cae a DATABASE_URL", () => {
    expect(getWorkerDatabaseUrl({ DATABASE_URL: "postgres://d" })).toBe("postgres://d");
  });

  it("en producción exige WORKER_DATABASE_URL y no cae a DATABASE_URL", () => {
    expect(() =>
      getWorkerDatabaseUrl({ NODE_ENV: "production", DATABASE_URL: "postgres://d" }),
    ).toThrow("WORKER_DATABASE_URL must be set in production");
  });

  it("MP_WEBHOOK_SECRET: obligatorio en producción, opcional (undefined) fuera", () => {
    expect(getWebhookSecret({ MP_WEBHOOK_SECRET: "s" })).toBe("s");
    expect(getWebhookSecret({})).toBeUndefined();
    expect(getWebhookSecret({ MP_WEBHOOK_SECRET: "  " })).toBeUndefined();
    expect(() => getWebhookSecret({ NODE_ENV: "production" })).toThrow(
      "MP_WEBHOOK_SECRET must be set in production",
    );
  });

  it("PAGOS_TOKENS_KEY: clave de 32 bytes en base64; en producción es obligatoria", () => {
    const k = Buffer.alloc(32, 7).toString("base64");
    expect(getPagosTokensKey({ PAGOS_TOKENS_KEY: k })?.length).toBe(32);
    expect(getPagosTokensKey({})).toBeUndefined();
    expect(() => getPagosTokensKey({ PAGOS_TOKENS_KEY: "corta" })).toThrow();
    expect(() => getPagosTokensKey({ NODE_ENV: "production" })).toThrow(
      "PAGOS_TOKENS_KEY must be set in production",
    );
  });

  it("tope del cuerpo del webhook: 64 KB por defecto, configurable y validado", () => {
    expect(getWebhookMaxBytes({})).toBe(65536);
    expect(getWebhookMaxBytes({ WEBHOOK_MAX_BYTES: "1024" })).toBe(1024);
    expect(() => getWebhookMaxBytes({ WEBHOOK_MAX_BYTES: "0" })).toThrow();
  });

  it("MP_NOTIFICATION_URL: https y obligatoria en producción; en desarrollo cae al webhook local", () => {
    const url = "https://turnia.example/webhooks/mercadopago";
    expect(getNotificationUrl({ MP_NOTIFICATION_URL: url })).toBe(url);
    expect(getNotificationUrl({ MP_NOTIFICATION_URL: ` ${url} `, NODE_ENV: "production" })).toBe(
      url,
    );
    expect(getNotificationUrl({})).toBe("http://localhost:3001/webhooks/mercadopago");
    expect(getNotificationUrl({ WORKER_HEALTH_PORT: "4000" })).toBe(
      "http://localhost:4000/webhooks/mercadopago",
    );
    expect(() => getNotificationUrl({ NODE_ENV: "production" })).toThrow(
      "MP_NOTIFICATION_URL must be set in production",
    );
    expect(() =>
      getNotificationUrl({ NODE_ENV: "production", MP_NOTIFICATION_URL: "http://x.example/w" }),
    ).toThrow("MP_NOTIFICATION_URL must be an https URL in production");
    // En producción tiene que apuntar al endpoint del webhook (un typo dejaría los pagos sin avisar).
    for (const mala of [
      "https://turnia.example/",
      "https://turnia.example/webhooks/otro",
      "https://turnia.example/webhooks/mercadopago/extra",
      "https://turnia.example/api",
    ]) {
      expect(() =>
        getNotificationUrl({ NODE_ENV: "production", MP_NOTIFICATION_URL: mala }),
      ).toThrow("MP_NOTIFICATION_URL must end with /webhooks/mercadopago in production");
    }
    expect(
      getNotificationUrl({
        NODE_ENV: "production",
        MP_NOTIFICATION_URL: "https://turnia.example/prefijo/webhooks/mercadopago",
      }),
    ).toBe("https://turnia.example/prefijo/webhooks/mercadopago");
    expect(() => getNotificationUrl({ MP_NOTIFICATION_URL: "no es una url" })).toThrow(
      "MP_NOTIFICATION_URL must be a valid URL",
    );
  });
});
