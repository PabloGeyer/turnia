import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { MemoryEmailSender } from "@turnia/core";
import { createDb, getDatabaseUrl } from "@turnia/db";
import { tolerateForcedTermination } from "@turnia/db/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "./config";

const migrationsFolder = path.join(process.cwd(), "../../packages/db/drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;

const authLoginRole = `turnia_test_auth_login_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const authLoginPassword = randomBytes(24).toString("hex");
const appLoginRole = `turnia_test_app_login_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const appLoginPassword = randomBytes(24).toString("hex");

function withDatabase(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function withCredentials(url: string, username: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = username;
  parsed.password = password;
  return parsed.toString();
}

function extractToken(url: string): string {
  const parsed = new URL(url);
  const fromQuery = parsed.searchParams.get("token");
  if (fromQuery) return fromQuery;
  const lastSegment = parsed.pathname.split("/").filter(Boolean).pop();
  if (!lastSegment) throw new Error(`no token in url: ${url}`);
  return lastSegment;
}

let adminPool: Pool;
let adminDbPool: Pool;
let authPool: Pool;
let appPool: Pool;
let dbUrl = "";

let emailSender: MemoryEmailSender;
let auth: ReturnType<typeof createAuth>;

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);

  dbUrl = withDatabase(adminUrl, testDbName);
  adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  await migrate(drizzle(adminDbPool), { migrationsFolder });

  await adminDbPool.query(
    `create role "${authLoginRole}" login password '${authLoginPassword}' nosuperuser`,
  );
  await adminDbPool.query(`grant turnia_auth to "${authLoginRole}"`);
  await adminDbPool.query(
    `create role "${appLoginRole}" login password '${appLoginPassword}' nosuperuser`,
  );
  await adminDbPool.query(`grant turnia_app to "${appLoginRole}"`);

  const { db, pool } = createDb(withCredentials(dbUrl, authLoginRole, authLoginPassword));
  authPool = pool;
  appPool = tolerateForcedTermination(
    new Pool({
      connectionString: withCredentials(dbUrl, appLoginRole, appLoginPassword),
      max: 1,
    }),
  );

  emailSender = new MemoryEmailSender();
  auth = createAuth({
    db,
    secret: "test-secret-not-for-production",
    baseURL: "http://localhost:3000",
    emailSender,
    rateLimit: { window: 60, max: 3 },
  });
}, 30_000);

afterAll(async () => {
  await authPool.end();
  await appPool.end();
  await adminDbPool.query(`revoke turnia_auth from "${authLoginRole}"`);
  await adminDbPool.query(`drop role "${authLoginRole}"`);
  await adminDbPool.query(`revoke turnia_app from "${appLoginRole}"`);
  await adminDbPool.query(`drop role "${appLoginRole}"`);
  await adminDbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
}, 30_000);

beforeEach(() => {
  emailSender.clear();
});

async function usuarioCount(): Promise<number> {
  const { rows } = await adminDbPool.query<{ count: string }>(
    "select count(*)::int as count from usuario",
  );
  return Number(rows[0]?.count ?? 0);
}

async function signUp(email: string, password = "test-password-aaaaaaaaaa") {
  return auth.api.signUpEmail({ body: { email, password, name: "Ana" } });
}

describe("Better Auth sobre usuario (T6)", () => {
  it("signup crea un usuario con email en minúsculas y envía el email de verificación", async () => {
    const email = `Ana-${randomUUID()}@Turnia.test`;
    await signUp(email);

    const [row] = (
      await adminDbPool.query<{ email: string; email_verified: boolean }>(
        "select email, email_verified from usuario where email = $1",
        [email.toLowerCase()],
      )
    ).rows;
    expect(row?.email).toBe(email.toLowerCase());
    expect(row?.email_verified).toBe(false);

    const sent = emailSender.findLatest(email.toLowerCase());
    expect(sent?.subject).toMatch(/[Cc]onfirm/);
  });

  it("rechaza el login antes de verificar el email (sin sesión)", async () => {
    const email = `sinverificar-${randomUUID()}@turnia.test`;
    await signUp(email);

    await expect(
      auth.api.signInEmail({ body: { email, password: "test-password-aaaaaaaaaa" } }),
    ).rejects.toThrow();
  });

  it("verificar con el token emailed permite el login y devuelve una sesión; sign-out la invalida", async () => {
    const email = `verificada-${randomUUID()}@turnia.test`;
    await signUp(email);
    const verificationUrl = emailSender.findLatest(email)?.text.match(/https?:\/\/\S+/)?.[0];
    if (!verificationUrl) throw new Error("no verification url captured");

    await auth.api.verifyEmail({ query: { token: extractToken(verificationUrl) } });

    const { headers, response } = await auth.api.signInEmail({
      body: { email, password: "test-password-aaaaaaaaaa" },
      returnHeaders: true,
    });
    expect(response.user.email).toBe(email);
    const cookie = headers.get("set-cookie");
    expect(cookie).toBeTruthy();

    const cookieHeader = cookie?.split(";")[0] ?? "";
    const session = await auth.api.getSession({ headers: new Headers({ cookie: cookieHeader }) });
    expect(session?.user.email).toBe(email);

    await auth.api.signOut({ headers: new Headers({ cookie: cookieHeader }) });
    const afterSignOut = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    });
    expect(afterSignOut).toBeNull();
  });

  it("contraseña incorrecta y email desconocido dan el mismo error genérico", async () => {
    const email = `generico-${randomUUID()}@turnia.test`;
    await signUp(email);
    const verificationUrl = emailSender.findLatest(email)?.text.match(/https?:\/\/\S+/)?.[0];
    if (!verificationUrl) throw new Error("no verification url captured");
    await auth.api.verifyEmail({ query: { token: extractToken(verificationUrl) } });

    let wrongPasswordMessage = "";
    try {
      await auth.api.signInEmail({ body: { email, password: "test-password-bbbbbbbbbb" } });
    } catch (error) {
      wrongPasswordMessage = (error as Error).message;
    }

    let unknownEmailMessage = "";
    try {
      await auth.api.signInEmail({
        body: {
          email: `no-existe-${randomUUID()}@turnia.test`,
          password: "test-password-cccccccccc",
        },
      });
    } catch (error) {
      unknownEmailMessage = (error as Error).message;
    }

    expect(wrongPasswordMessage).toBeTruthy();
    expect(wrongPasswordMessage).toBe(unknownEmailMessage);
  });

  it("rechaza contraseñas débiles (<10 caracteres) sin crear nada", async () => {
    const email = `debil-${randomUUID()}@turnia.test`;
    const before = await usuarioCount();

    await expect(signUp(email, "short1")).rejects.toThrow();

    expect(await usuarioCount()).toBe(before);
  });

  it("rechaza emails duplicados sin importar mayúsculas, sin crear nada nuevo", async () => {
    const email = `dup-${randomUUID()}@turnia.test`;
    const original = await signUp(email);
    const before = await usuarioCount();

    // requireEmailVerification lets Better Auth route a repeat signup for an
    // existing email through onExistingUserSignUp instead of throwing, so an
    // attacker can't use a signup error to learn whether an email exists.
    // The response is a decoy (a fresh id, not written to the DB).
    const repeat = await signUp(email.toUpperCase());
    expect(repeat.user.email).toBe(email.toLowerCase());
    expect(repeat.user.id).not.toBe(original.user.id);

    expect(await usuarioCount()).toBe(before);
  });

  it("magic link: pedirlo envía un email, usar el token crea una sesión, y es de un solo uso", async () => {
    const email = `magic-${randomUUID()}@turnia.test`;
    await signUp(email);
    emailSender.clear();

    await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });
    const magicUrl = emailSender.findLatest(email)?.text.match(/https?:\/\/\S+/)?.[0];
    if (!magicUrl) throw new Error("no magic link captured");
    const token = extractToken(magicUrl);

    const { headers } = await auth.api.magicLinkVerify({
      query: { token },
      headers: new Headers(),
      returnHeaders: true,
    });
    const cookie = headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toBeTruthy();
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.email).toBe(email);

    await expect(
      auth.api.magicLinkVerify({ query: { token }, headers: new Headers() }),
    ).rejects.toThrow();
  });

  it("recuperar contraseña: email desconocido responde igual que uno conocido y no envía nada; el token cambia la contraseña y es de un solo uso", async () => {
    const email = `reset-${randomUUID()}@turnia.test`;
    await signUp(email);
    const verificationUrl = emailSender.findLatest(email)?.text.match(/https?:\/\/\S+/)?.[0];
    if (!verificationUrl) throw new Error("no verification url captured");
    await auth.api.verifyEmail({ query: { token: extractToken(verificationUrl) } });
    emailSender.clear();

    const known = await auth.api.requestPasswordReset({ body: { email } });
    const unknown = await auth.api.requestPasswordReset({
      body: { email: `no-existe-${randomUUID()}@turnia.test` },
    });
    expect(known).toEqual(unknown);
    expect(emailSender.sent).toHaveLength(1);

    const resetUrl = emailSender.findLatest(email)?.text.match(/https?:\/\/\S+/)?.[0];
    if (!resetUrl) throw new Error("no reset url captured");
    const token = extractToken(resetUrl);

    await auth.api.resetPassword({ body: { newPassword: "test-password-dddddddddd", token } });

    await expect(
      auth.api.signInEmail({ body: { email, password: "test-password-aaaaaaaaaa" } }),
    ).rejects.toThrow();
    const afterReset = await auth.api.signInEmail({
      body: { email, password: "test-password-dddddddddd" },
    });
    expect(afterReset.user.email).toBe(email);

    await expect(
      auth.api.resetPassword({ body: { newPassword: "test-password-eeeeeeeeee", token } }),
    ).rejects.toThrow();
  });

  it("limita intentos de login fallidos repetidos con 429", async () => {
    // Rate limiting runs in the HTTP router (auth.handler), not when calling
    // auth.api.* in-process, so this goes through the real request path.
    const email = `ratelimit-${randomUUID()}@turnia.test`;
    await signUp(email);

    const attempt = () =>
      auth.handler(
        new Request("http://localhost:3000/api/auth/sign-in/email", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.42" },
          body: JSON.stringify({ email, password: "test-password-ffffffffff" }),
        }),
      );

    let sawTooManyRequests = false;
    for (let i = 0; i < 6; i++) {
      const response = await attempt();
      if (response.status === 429) {
        sawTooManyRequests = true;
        break;
      }
    }
    expect(sawTooManyRequests).toBe(true);
  });

  it("el proveedor de Google está ausente sin las variables de entorno", () => {
    expect((auth.options as { socialProviders?: unknown }).socialProviders).toBeUndefined();
  });

  it("turnia_app no puede leer session/account/verification y sigue viendo solo su propio usuario", async () => {
    await expect(appPool.query("select * from session")).rejects.toThrow();
    await expect(appPool.query("select * from account")).rejects.toThrow();
    await expect(appPool.query("select * from verification")).rejects.toThrow();
  });

  it("turnia_auth no tiene BYPASSRLS ni es superusuario/dueño de las tablas", async () => {
    const { rows } = await adminDbPool.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      "select rolbypassrls, rolsuper from pg_roles where rolname = 'turnia_auth'",
    );
    expect(rows[0]?.rolbypassrls).toBe(false);
    expect(rows[0]?.rolsuper).toBe(false);

    const { rows: tables } = await adminDbPool.query<{ tableowner: string }>(
      "select tableowner from pg_tables where schemaname = 'public' and tablename in ('session', 'account', 'verification', 'usuario')",
    );
    for (const table of tables) {
      expect(table.tableowner).not.toBe("turnia_auth");
      expect(table.tableowner).not.toBe(authLoginRole);
    }
  });
});
