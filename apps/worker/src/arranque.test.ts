import { EntornoInvalidoError } from "@turnia/core";
import { RolRuntimePeligrosoError } from "@turnia/db";
import { describe, expect, it, vi } from "vitest";
import { verificarArranque } from "./arranque.js";

const clave = (n: number) => Buffer.alloc(32, n).toString("base64");
const PRODUCCION_COMPLETA: Record<string, string> = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://app:pw1@db:5432/turnia",
  AUTH_DATABASE_URL: "postgres://auth:pw2@db:5432/turnia",
  WORKER_DATABASE_URL: "postgres://worker:pw3@db:5432/turnia",
  BOT_DATABASE_URL: "postgres://bot:pw4@db:5432/turnia",
  REDIS_URL: "redis://redis:6379",
  BETTER_AUTH_SECRET: "a".repeat(40),
  BETTER_AUTH_URL: "https://turnia.example.com",
  AUTH_CLIENT_IP_HEADER: "x-real-ip",
  PAGOS_TOKENS_KEY: clave(1),
  WHATSAPP_TOKENS_KEY: clave(2),
  ALERTAS_CODIGO_SECRET: "b".repeat(32),
  RESEND_API_KEY: "re_throwaway",
  EMAIL_FROM: "Turnia <no-reply@turnia.example.com>",
  MP_WEBHOOK_SECRET: "c".repeat(32),
  MP_NOTIFICATION_URL: "https://worker.turnia.example.com/webhooks/mercadopago",
  WA_APP_ID: "123",
  WA_APP_SECRET: "d".repeat(32),
  WA_VERIFY_TOKEN: "e".repeat(24),
};

describe("verificarArranque (worker)", () => {
  it("outside production it checks nothing (no env validation, no database)", async () => {
    const verificarRoles = vi.fn();
    await verificarArranque({ NODE_ENV: "development" }, { verificarRoles });
    await verificarArranque({}, { verificarRoles });
    expect(verificarRoles).not.toHaveBeenCalled();
  });

  it("in production with a missing variable it rejects with ONE message and never touches the database", async () => {
    const verificarRoles = vi.fn();
    const { REDIS_URL: _omitida, ...env } = PRODUCCION_COMPLETA;
    const error = await verificarArranque(env, { verificarRoles }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EntornoInvalidoError);
    expect((error as Error).message).toContain("REDIS_URL");
    expect(verificarRoles).not.toHaveBeenCalled();
  });

  it("in production with a valid environment it verifies the runtime logins (WORKER_DATABASE_URL, BOT_DATABASE_URL)", async () => {
    const verificarRoles = vi.fn().mockResolvedValue(undefined);
    await verificarArranque(PRODUCCION_COMPLETA, { verificarRoles });
    expect(verificarRoles).toHaveBeenCalledWith([
      { etiqueta: "WORKER_DATABASE_URL", url: PRODUCCION_COMPLETA.WORKER_DATABASE_URL },
      { etiqueta: "BOT_DATABASE_URL", url: PRODUCCION_COMPLETA.BOT_DATABASE_URL },
    ]);
  });

  it("refuses to start when a runtime login is superuser/BYPASSRLS", async () => {
    const verificarRoles = vi.fn().mockRejectedValue(new RolRuntimePeligrosoError("rol peligroso"));
    await expect(verificarArranque(PRODUCCION_COMPLETA, { verificarRoles })).rejects.toThrow(
      "rol peligroso",
    );
  });
});
