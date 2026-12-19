import { afterEach, describe, expect, it, vi } from "vitest";

const ENV_KEYS = [
  "BETTER_AUTH_SECRET",
  "AUTH_DATABASE_URL",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "AUTH_CLIENT_IP_HEADER",
] as const;

const originalEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) originalEnv[key] = process.env[key];

function setEnv(nodeEnv: string, overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  vi.stubEnv("NODE_ENV", nodeEnv);
  for (const key of ENV_KEYS) {
    const value = overrides[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadGetAuth() {
  vi.resetModules();
  const mod = await import("./instance");
  return mod.getAuth;
}

describe("getAuth production config guards (T6, S10)", () => {
  it("throws when AUTH_DATABASE_URL is missing in production", async () => {
    setEnv("production", {
      BETTER_AUTH_SECRET: "a-real-secret",
      RESEND_API_KEY: "re_key",
      EMAIL_FROM: "no-responder@turnia.app",
    });
    const getAuth = await loadGetAuth();
    expect(() => getAuth()).toThrow(/AUTH_DATABASE_URL/);
  });

  it("throws when BETTER_AUTH_SECRET is missing in production", async () => {
    setEnv("production", {
      AUTH_DATABASE_URL: "postgres://user:pass@localhost:5432/turnia",
      RESEND_API_KEY: "re_key",
      EMAIL_FROM: "no-responder@turnia.app",
    });
    const getAuth = await loadGetAuth();
    expect(() => getAuth()).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("throws when email config (RESEND_API_KEY/EMAIL_FROM) is missing in production", async () => {
    setEnv("production", {
      AUTH_DATABASE_URL: "postgres://user:pass@localhost:5432/turnia",
      BETTER_AUTH_SECRET: "a-real-secret",
    });
    const getAuth = await loadGetAuth();
    expect(() => getAuth()).toThrow(/RESEND_API_KEY/);
  });

  it("throws when AUTH_CLIENT_IP_HEADER is missing in production", async () => {
    setEnv("production", {
      AUTH_DATABASE_URL: "postgres://user:pass@localhost:5432/turnia",
      BETTER_AUTH_SECRET: "a-real-secret",
      RESEND_API_KEY: "re_key",
      EMAIL_FROM: "no-responder@turnia.app",
    });
    const getAuth = await loadGetAuth();
    expect(() => getAuth()).toThrow(/AUTH_CLIENT_IP_HEADER/);
  });

  it("does not throw in development without any of these set", async () => {
    setEnv("development", {});
    const getAuth = await loadGetAuth();
    expect(() => getAuth()).not.toThrow();
  });
});
