import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import { RolRuntimePeligrosoError, verificarLoginsRuntime } from "./rol-runtime.js";
import { tolerateForcedTermination } from "./test-utils.js";

const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const password = randomBytes(18).toString("hex");
const roles = { normal: `wrk_rt_${suffix}_normal`, bypass: `wrk_rt_${suffix}_bypass` };
const adminUrl = getDatabaseUrl();
const como = (user: string, pass = password) => {
  const u = new URL(adminUrl);
  u.username = user;
  u.password = pass;
  return u.toString();
};

describe("verificarLoginsRuntime", () => {
  let admin: Pool;

  beforeAll(async () => {
    admin = tolerateForcedTermination(new Pool({ connectionString: adminUrl, max: 1 }));
    await admin.query(
      `create role "${roles.normal}" login password '${password}' nosuperuser nobypassrls`,
    );
    await admin.query(
      `create role "${roles.bypass}" login password '${password}' nosuperuser bypassrls`,
    );
  });

  afterAll(async () => {
    for (const r of Object.values(roles)) await admin.query(`drop role if exists "${r}"`);
    await admin.end();
  });

  it("accepts logins that are neither superuser nor BYPASSRLS", async () => {
    await expect(
      verificarLoginsRuntime([
        { etiqueta: "DATABASE_URL", url: como(roles.normal) },
        { etiqueta: "BOT_DATABASE_URL", url: como(roles.normal) },
      ]),
    ).resolves.toBeUndefined();
  });

  it("refuses a superuser login, naming the variable and the role", async () => {
    const error = await verificarLoginsRuntime([{ etiqueta: "DATABASE_URL", url: adminUrl }]).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RolRuntimePeligrosoError);
    expect((error as Error).message).toContain("DATABASE_URL");
    expect((error as Error).message).toContain("SUPERUSER");
  });

  it("refuses a BYPASSRLS login and reports every offending variable in ONE error", async () => {
    const error = await verificarLoginsRuntime([
      { etiqueta: "DATABASE_URL", url: como(roles.normal) },
      { etiqueta: "AUTH_DATABASE_URL", url: como(roles.bypass) },
      { etiqueta: "WORKER_DATABASE_URL", url: adminUrl },
    ]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RolRuntimePeligrosoError);
    const mensaje = (error as Error).message;
    expect(mensaje).toContain("AUTH_DATABASE_URL");
    expect(mensaje).toContain("BYPASSRLS");
    expect(mensaje).toContain("WORKER_DATABASE_URL");
    expect(mensaje).not.toContain(`DATABASE_URL (rol "${roles.normal}`);
    expect(mensaje).not.toContain(password);
  });

  it("an unreachable database fails the check without leaking the password", async () => {
    const u = new URL(adminUrl);
    u.port = "1";
    u.password = "SENTINEL-password";
    const error = await verificarLoginsRuntime([{ etiqueta: "DATABASE_URL", url: u.toString() }], {
      timeoutMs: 2000,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("DATABASE_URL");
    expect((error as Error).message).not.toContain("SENTINEL-password");
  });
});
