import { randomBytes, randomInt, randomUUID } from "node:crypto";
import path from "node:path";
import { MemoryEmailSender } from "@turnia/core";
import { createDb, emailDelBot, getDatabaseUrl } from "@turnia/db";
import { tolerateForcedTermination } from "@turnia/db/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "./config";
import { maskSignInEmailErrors } from "./mask-sign-in-errors";

const migrationsFolder = path.join(process.cwd(), "../../packages/db/drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;

const authLoginRole = `turnia_test_auth_login_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const authLoginPassword = randomBytes(24).toString("hex");
const appLoginRole = `turnia_test_app_login_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const appLoginPassword = randomBytes(24).toString("hex");
const TEST_ISOLATION_IP_HEADER = "x-test-isolation-ip";

/** A syntactically valid, never-reused IPv4 address (Better Auth rejects non-IP header values). */
function freshTestIp(): string {
  return `10.${randomInt(1, 255)}.${randomInt(0, 255)}.${randomInt(1, 255)}`;
}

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
let authDb: ReturnType<typeof createDb>["db"];
/**
 * Same db/emailSender as `auth`, but a much higher rate limit, so the
 * deliberately rate-limit-exhausting tests elsewhere in this file (same
 * fixed test-mode IP key, shared in-memory storage) don't 429 these.
 */
let authHighRateLimit: ReturnType<typeof createAuth>;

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
  authDb = db;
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
  authHighRateLimit = createAuth({
    db,
    secret: "test-secret-not-for-production",
    baseURL: "http://localhost:3000",
    emailSender,
    // Better Auth hardcodes a special rate-limit rule for /sign-in* and
    // /sign-up* (max 3 per 10s) that ignores this `rateLimit.max`
    // altogether, so a higher top-level max alone would not stop these
    // tests from sharing the same exhausted fixed-IP bucket as the
    // deliberately rate-limit-exhausting tests. clientIpHeader lets each
    // call below carry its own fresh, never-reused key instead.
    rateLimit: { window: 60, max: 1000 },
    clientIpHeader: TEST_ISOLATION_IP_HEADER,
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

/** Goes through the real HTTP surface: auth.handler + the route's own response masking. */
async function handleRequest(
  authInstance: ReturnType<typeof createAuth>,
  path: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
) {
  const request = new Request(`http://localhost:3000/api/auth${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [TEST_ISOLATION_IP_HEADER]: freshTestIp(),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const response = await authInstance.handler(request);
  return maskSignInEmailErrors(request, response);
}

async function signInThroughHandler(
  email: string,
  password: string,
  extraHeaders: Record<string, string> = {},
) {
  return handleRequest(authHighRateLimit, "/sign-in/email", { email, password }, extraHeaders);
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

  it("limita intentos de login fallidos repetidos con 429 (sin header de IP de confianza configurado)", async () => {
    // Rate limiting runs in the HTTP router (auth.handler), not when calling
    // auth.api.* in-process, so this goes through the real request path.
    const email = `ratelimit-${randomUUID()}@turnia.test`;
    await signUp(email);

    // Blocker 2 (spoofed X-Forwarded-For): a distinct, single-value XFF on
    // every attempt must NOT let the client pick its own rate-limit bucket.
    // `auth` has no clientIpHeader configured, so x-forwarded-for is never
    // trusted and every attempt falls back to the same fixed test-mode key.
    const attempt = (i: number) =>
      auth.handler(
        new Request("http://localhost:3000/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `203.0.113.${i}`,
          },
          body: JSON.stringify({ email, password: "test-password-ffffffffff" }),
        }),
      );

    let sawTooManyRequests = false;
    for (let i = 0; i < 6; i++) {
      const response = await attempt(i);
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

describe("Blocker 1 (S9): no enumeración de cuentas a través del handler público", () => {
  it("email desconocido, contraseña incorrecta y email sin verificar con contraseña correcta dan la misma respuesta", async () => {
    const unverifiedEmail = `sin-verificar-handler-${randomUUID()}@turnia.test`;
    await signUp(unverifiedEmail);
    emailSender.clear();

    const verifiedEmail = `verificada-handler-${randomUUID()}@turnia.test`;
    await signUp(verifiedEmail);
    const verificationUrl = emailSender
      .findLatest(verifiedEmail)
      ?.text.match(/https?:\/\/\S+/)?.[0];
    if (!verificationUrl) throw new Error("no verification url captured");
    await auth.api.verifyEmail({ query: { token: extractToken(verificationUrl) } });

    const unknownResponse = await signInThroughHandler(
      `no-existe-handler-${randomUUID()}@turnia.test`,
      "test-password-cccccccccc",
    );
    const wrongPasswordResponse = await signInThroughHandler(
      verifiedEmail,
      "test-password-bbbbbbbbbb",
    );
    const unverifiedResponse = await signInThroughHandler(
      unverifiedEmail,
      "test-password-aaaaaaaaaa",
    );

    expect(unknownResponse.status).toBe(401);
    expect(wrongPasswordResponse.status).toBe(401);
    expect(unverifiedResponse.status).toBe(401);

    const [unknownBody, wrongPasswordBody, unverifiedBody] = await Promise.all([
      unknownResponse.json(),
      wrongPasswordResponse.json(),
      unverifiedResponse.json(),
    ]);
    expect(unknownBody).toEqual(wrongPasswordBody);
    expect(unknownBody).toEqual(unverifiedBody);
    expect(unknownBody.code).toBe("INVALID_EMAIL_OR_PASSWORD");
  });

  it("sign-in con email sin verificar y contraseña correcta reenvía el email de verificación", async () => {
    const email = `reenvio-${randomUUID()}@turnia.test`;
    await signUp(email);
    emailSender.clear();

    await signInThroughHandler(email, "test-password-aaaaaaaaaa");

    expect(emailSender.findLatest(email)).toBeTruthy();
  });

  it("signup de un email existente responde igual (forma/estado) que uno nuevo, a través del handler", async () => {
    const newEmail = `nuevo-handler-${randomUUID()}@turnia.test`;
    const existingEmail = `existente-handler-${randomUUID()}@turnia.test`;
    await signUp(existingEmail);

    const newResponse = await handleRequest(authHighRateLimit, "/sign-up/email", {
      email: newEmail,
      password: "test-password-aaaaaaaaaa",
      name: "Ana",
    });
    const existingResponse = await handleRequest(authHighRateLimit, "/sign-up/email", {
      email: existingEmail,
      password: "test-password-aaaaaaaaaa",
      name: "Ana",
    });

    expect(newResponse.status).toBe(existingResponse.status);
    const [newBody, existingBody] = await Promise.all([
      newResponse.json(),
      existingResponse.json(),
    ]);
    expect(Object.keys(newBody).sort()).toEqual(Object.keys(existingBody).sort());
  });

  it("link mágico responde igual para un email conocido y uno desconocido, a través del handler", async () => {
    const knownEmail = `magic-handler-${randomUUID()}@turnia.test`;
    await signUp(knownEmail);
    emailSender.clear();

    const knownResponse = await handleRequest(authHighRateLimit, "/sign-in/magic-link", {
      email: knownEmail,
    });
    const unknownResponse = await handleRequest(authHighRateLimit, "/sign-in/magic-link", {
      email: `no-existe-magic-${randomUUID()}@turnia.test`,
    });

    expect(knownResponse.status).toBe(unknownResponse.status);
    const [knownBody, unknownBody] = await Promise.all([
      knownResponse.json(),
      unknownResponse.json(),
    ]);
    expect(knownBody).toEqual(unknownBody);
  });

  it("recuperar contraseña responde igual para un email conocido y uno desconocido, a través del handler", async () => {
    const knownEmail = `reset-handler-${randomUUID()}@turnia.test`;
    await signUp(knownEmail);
    emailSender.clear();

    const knownResponse = await handleRequest(authHighRateLimit, "/request-password-reset", {
      email: knownEmail,
    });
    const unknownResponse = await handleRequest(authHighRateLimit, "/request-password-reset", {
      email: `no-existe-reset-${randomUUID()}@turnia.test`,
    });

    expect(knownResponse.status).toBe(unknownResponse.status);
    const [knownBody, unknownBody] = await Promise.all([
      knownResponse.json(),
      unknownResponse.json(),
    ]);
    expect(knownBody).toEqual(unknownBody);
  });
});

describe("Blocker 2 (S9): rate limit por IP real, no por header spoofeable", () => {
  it("con un header de IP de confianza configurado, valores distintos de ese header se limitan de forma independiente", async () => {
    const trustedHeader = "x-test-client-ip";
    // Reuses the same db/pool as `auth` (no new Postgres connection): only
    // the rate-limit config differs between the two instances.
    const authWithTrustedHeader = createAuth({
      db: authDb,
      secret: "test-secret-not-for-production",
      baseURL: "http://localhost:3000",
      emailSender,
      rateLimit: { window: 60, max: 3 },
      clientIpHeader: trustedHeader,
    });

    const email = `ratelimit-trusted-${randomUUID()}@turnia.test`;
    await auth.api.signUpEmail({
      body: { email, password: "test-password-aaaaaaaaaa", name: "Ana" },
    });

    const attempt = (ip: string) =>
      authWithTrustedHeader.handler(
        new Request("http://localhost:3000/api/auth/sign-in/email", {
          method: "POST",
          headers: { "content-type": "application/json", [trustedHeader]: ip },
          body: JSON.stringify({ email, password: "test-password-ffffffffff" }),
        }),
      );

    // Client A: 3 failed attempts (at the limit, not over it yet).
    for (let i = 0; i < 3; i++) {
      const response = await attempt("198.51.100.10");
      expect(response.status).not.toBe(429);
    }
    // Client B, a different trusted-header value: still has its own budget.
    const clientBFirstAttempt = await attempt("198.51.100.20");
    expect(clientBFirstAttempt.status).not.toBe(429);

    // Client A is now over its own limit.
    const clientAOverLimit = await attempt("198.51.100.10");
    expect(clientAOverLimit.status).toBe(429);
  });
});

describe("Bot del negocio: ningún flujo de auth lo alcanza (cuenta de servicio, S4)", () => {
  /** Crea el usuario Bot como lo haría la migración (el superusuario esquiva el trigger de email reservado). */
  async function crearBot(): Promise<{ id: string; email: string }> {
    const email = emailDelBot(randomUUID());
    const { rows } = await adminDbPool.query<{ id: string }>(
      "insert into usuario (email, nombre, email_verified) values ($1, 'Bot', true) returning id",
      [email],
    );
    return { id: rows[0]?.id ?? "", email };
  }
  const sesiones = async (usuarioId: string) =>
    Number(
      (
        await adminDbPool.query("select count(*)::int as n from session where user_id = $1", [
          usuarioId,
        ])
      ).rows[0]?.n,
    );
  const verificaciones = async () =>
    Number((await adminDbPool.query("select count(*)::int as n from verification")).rows[0]?.n);
  const cuentas = async (usuarioId: string) =>
    Number(
      (
        await adminDbPool.query("select count(*)::int as n from account where user_id = $1", [
          usuarioId,
        ])
      ).rows[0]?.n,
    );
  const variantes = (email: string) => [
    email,
    email.toUpperCase(),
    ` ${email} `.trim().replace("bot+", "Bot+").replace("turnia.invalid", "Turnia.Invalid"),
  ];

  it("link mágico: no manda mail, no deja token y responde igual que para un email desconocido", async () => {
    const bot = await crearBot();
    const desconocido = await handleRequest(authHighRateLimit, "/sign-in/magic-link", {
      email: `nadie-${randomUUID()}@turnia.test`,
    });
    for (const email of variantes(bot.email)) {
      emailSender.clear();
      const antes = await verificaciones();
      const r = await handleRequest(authHighRateLimit, "/sign-in/magic-link", { email });
      expect(r.status).toBe(desconocido.status);
      expect(await r.json()).toEqual(await desconocido.clone().json());
      expect(emailSender.sent).toHaveLength(0);
      expect(await verificaciones()).toBe(antes);
    }
    expect(await sesiones(bot.id)).toBe(0);
  });

  it("magicLinkVerify con un token válido para el Bot no crea sesión (defensa en profundidad)", async () => {
    const bot = await crearBot();
    const token = `forjado-${randomUUID()}`;
    await adminDbPool.query(
      "insert into verification (identifier, value, expires_at) values ($1, $2, now() + interval '5 minutes')",
      [
        `magic-link:${token}`,
        JSON.stringify({ type: "magic-link", email: bot.email, name: "Bot" }),
      ],
    );
    const res = await auth.handler(
      new Request(
        `http://localhost:3000/api/auth/magic-link/verify?token=${token}&callbackURL=${encodeURIComponent("http://localhost:3000/")}`,
        { headers: { origin: "http://localhost:3000" } },
      ),
    );
    // El token se encontró y se consumió (no es INVALID_TOKEN), pero no hay sesión ni cookie.
    expect(res.headers.get("location") ?? "").not.toMatch(/INVALID_TOKEN/);
    expect(res.headers.get("set-cookie") ?? "").not.toMatch(/session_token/);
    expect(await sesiones(bot.id)).toBe(0);
  });

  it("recuperar contraseña: no manda mail, no deja token y responde igual que para un desconocido", async () => {
    const bot = await crearBot();
    const desconocido = await handleRequest(authHighRateLimit, "/request-password-reset", {
      email: `nadie-${randomUUID()}@turnia.test`,
    });
    for (const email of variantes(bot.email)) {
      emailSender.clear();
      const antes = await verificaciones();
      const r = await handleRequest(authHighRateLimit, "/request-password-reset", { email });
      expect(r.status).toBe(desconocido.status);
      expect(await r.json()).toEqual(await desconocido.clone().json());
      expect(emailSender.sent).toHaveLength(0);
      expect(await verificaciones()).toBe(antes);
    }
    const viaApi = await auth.api.requestPasswordReset({ body: { email: bot.email } });
    expect(viaApi).toEqual(await desconocido.clone().json());
    expect(emailSender.sent).toHaveLength(0);
  });

  it("reenviar la verificación no manda mail al Bot", async () => {
    const bot = await crearBot();
    emailSender.clear();
    const r = await handleRequest(authHighRateLimit, "/send-verification-email", {
      email: bot.email,
    });
    expect(r.status).toBe(200);
    expect(emailSender.sent).toHaveLength(0);
  });

  it("sign-in con el email del Bot falla igual que uno desconocido, aun con una cuenta con contraseña", async () => {
    const bot = await crearBot();
    const password = "test-password-aaaaaaaaaa";
    const ctx = await authHighRateLimit.$context;
    await adminDbPool.query(
      "insert into account (account_id, provider_id, user_id, password) values ($1, 'credential', $2, $3)",
      [bot.id, bot.id, await ctx.password.hash(password)],
    );
    const desconocido = await signInThroughHandler(`nadie-${randomUUID()}@turnia.test`, password);
    for (const email of variantes(bot.email)) {
      const r = await signInThroughHandler(email, password);
      expect(r.status).toBe(desconocido.status);
      expect(await r.json()).toEqual(await desconocido.clone().json());
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    expect(await sesiones(bot.id)).toBe(0);
    // y aunque algo la creara por otro camino, la base de sesiones del Bot no se llena
    await expect(ctx.internalAdapter.createSession(bot.id)).rejects.toThrow();
    expect(await sesiones(bot.id)).toBe(0);
  });

  it("registrarse con un email reservado responde igual que con uno existente y no crea nada", async () => {
    const bot = await crearBot();
    const existente = `ya-existe-${randomUUID()}@turnia.test`;
    await signUp(existente);
    const antesUsuarios = await usuarioCount();
    const nuevoLibre = `${randomUUID()}@turnia.invalid`; // nunca registrado: igual está reservado
    emailSender.clear();
    const ref = await handleRequest(authHighRateLimit, "/sign-up/email", {
      email: existente,
      password: "test-password-aaaaaaaaaa",
      name: "Ana",
    });
    for (const email of [...variantes(bot.email), nuevoLibre]) {
      const r = await handleRequest(authHighRateLimit, "/sign-up/email", {
        email,
        password: "test-password-aaaaaaaaaa",
        name: "Ana",
      });
      expect(r.status).toBe(ref.status);
      expect(Object.keys(await r.json()).sort()).toEqual(
        Object.keys(await ref.clone().json()).sort(),
      );
    }
    expect(await usuarioCount()).toBe(antesUsuarios);
    expect(emailSender.sent.filter((m) => /invalid/i.test(m.to))).toHaveLength(0);
    expect(await cuentas(bot.id)).toBe(0);
  });

  it("ningún correo sale a una dirección reservada aunque un flujo llegue al sender", async () => {
    // Link mágico para un dominio reservado que no existe como usuario: tampoco se manda ni se guarda.
    emailSender.clear();
    const antes = await verificaciones();
    await auth.api.signInMagicLink({
      body: { email: `${randomUUID()}@turnia.invalid` },
      headers: new Headers(),
    });
    expect(emailSender.sent).toHaveLength(0);
    expect(await verificaciones()).toBe(antes);
  });

  it("vincular OAuth o cambiar el email hacia el Bot es rechazado", async () => {
    const bot = await crearBot();
    const ctx = await auth.$context;
    await expect(
      ctx.internalAdapter.linkAccount({
        accountId: "g-123",
        providerId: "google",
        userId: bot.id,
      }),
    ).rejects.toThrow();
    expect(await cuentas(bot.id)).toBe(0);
    const normal = `cambio-${randomUUID()}@turnia.test`;
    const { user } = await signUp(normal);
    await expect(
      ctx.internalAdapter.updateUser(user.id, { email: emailDelBot(randomUUID()) }),
    ).rejects.toThrow();
  });

  it("ninguna actualización del usuario Bot pasa (emailVerified, nombre, imagen), ni por id ni por email", async () => {
    const bot = await crearBot();
    const ctx = await auth.$context;
    for (const cambio of [{ emailVerified: false }, { name: "Otro" }, { image: "x" }]) {
      await expect(
        ctx.internalAdapter.updateUser(bot.id, cambio),
        JSON.stringify(cambio),
      ).rejects.toThrow();
    }
    await expect(
      ctx.internalAdapter.updateUserByEmail(bot.email, { name: "Otro" }),
    ).rejects.toThrow();
    const { rows } = await adminDbPool.query(
      "select nombre, email_verified from usuario where id = $1",
      [bot.id],
    );
    expect(rows[0]).toEqual({ nombre: "Bot", email_verified: true });
  });

  it("un usuario normal sigue pudiendo actualizarse", async () => {
    const { user } = await signUp(`upd-${randomUUID()}@turnia.test`);
    const ctx = await auth.$context;
    await ctx.internalAdapter.updateUser(user.id, { name: "Nuevo" });
    const { rows } = await adminDbPool.query("select nombre from usuario where id = $1", [user.id]);
    expect(rows[0]?.nombre).toBe("Nuevo");
  });

  it("filas forjadas de magic link y de reset para el Bot: 403 y sin sesiones ni cuentas", async () => {
    const bot = await crearBot();
    const token = `forjado-${randomUUID()}`;
    await adminDbPool.query(
      "insert into verification (identifier, value, expires_at) values ($1, $2, now() + interval '5 minutes')",
      [
        `magic-link:${token}`,
        JSON.stringify({ type: "magic-link", email: bot.email.toUpperCase(), name: "Bot" }),
      ],
    );
    // sin callbackURL, la API devuelve el error en lugar de redirigir
    const ml = await auth.handler(
      new Request(`http://localhost:3000/api/auth/magic-link/verify?token=${token}`, {
        headers: { origin: "http://localhost:3000" },
      }),
    );
    expect(ml.status).toBe(403);
    expect(ml.headers.get("set-cookie") ?? "").not.toMatch(/session_token/);

    const resetToken = `reset-${randomUUID()}`;
    await adminDbPool.query(
      "insert into verification (identifier, value, expires_at) values ($1, $2, now() + interval '5 minutes')",
      [`reset-password:${resetToken}`, bot.id],
    );
    const rs = await handleRequest(authHighRateLimit, "/reset-password", {
      newPassword: "test-password-zzzzzzzzzz",
      token: resetToken,
    });
    expect(rs.status).toBe(403);
    expect(await sesiones(bot.id)).toBe(0);
    expect(await cuentas(bot.id)).toBe(0);
  });

  it("los usuarios normales no se ven afectados", async () => {
    const email = `normal-${randomUUID()}@turnia.test`;
    await signUp(email);
    emailSender.clear();
    await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });
    expect(emailSender.findLatest(email)).toBeDefined();
    emailSender.clear();
    await auth.api.requestPasswordReset({ body: { email } });
    expect(emailSender.findLatest(email)).toBeDefined();
  });
});
