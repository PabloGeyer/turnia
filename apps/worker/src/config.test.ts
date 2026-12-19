import { describe, expect, it } from "vitest";
import { getHealthHost, getHealthPort, getRedisUrl } from "./config.js";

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
