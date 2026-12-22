import type { EmailSender } from "@turnia/core";
import { esEmailReservado, schema } from "@turnia/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { magicLink } from "better-auth/plugins/magic-link";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

const MIN_PASSWORD_LENGTH = 10;

export interface CreateAuthOptions {
  db: NodePgDatabase<typeof schema>;
  secret: string;
  baseURL: string;
  trustedOrigins?: string[] | undefined;
  emailSender: EmailSender;
  googleClientId?: string | undefined;
  googleClientSecret?: string | undefined;
  rateLimit?: { window?: number; max?: number } | undefined;
  /**
   * Header the reverse proxy overwrites with the real client IP (e.g.
   * "x-real-ip"). Required in production (see instance.ts); outside
   * production, omitting it makes the rate limiter key deterministic
   * instead of trusting a client-supplied header (see `advanced.ipAddress`
   * below).
   */
  clientIpHeader?: string | undefined;
  /**
   * Extra plugins appended after the built-in ones (magic link). Used by
   * `instance.ts` to add `nextCookies()`, which needs a live Next.js
   * request context (next/headers) that tests don't have.
   */
  extraPlugins?: Parameters<typeof betterAuth>[0] extends { plugins?: infer P } ? P : never;
}

function verificationEmail(url: string) {
  return {
    subject: "Confirmá tu cuenta de Turnia",
    html: `<p>Confirmá tu cuenta de Turnia haciendo clic <a href="${url}">acá</a>.</p>`,
    text: `Confirmá tu cuenta de Turnia entrando a este link: ${url}`,
  };
}

function resetPasswordEmail(url: string) {
  return {
    subject: "Restablecé tu contraseña de Turnia",
    html: `<p>Restablecé tu contraseña haciendo clic <a href="${url}">acá</a>. Si no fuiste vos, ignorá este mensaje.</p>`,
    text: `Restablecé tu contraseña entrando a este link: ${url}. Si no fuiste vos, ignorá este mensaje.`,
  };
}

function magicLinkEmail(url: string) {
  return {
    subject: "Tu link para ingresar a Turnia",
    html: `<p>Ingresá a Turnia haciendo clic <a href="${url}">acá</a>. El link vence pronto y se puede usar una sola vez.</p>`,
    text: `Ingresá a Turnia entrando a este link: ${url}. Vence pronto y se puede usar una sola vez.`,
  };
}

/** Same body Better Auth answers for an unknown email on each email-keyed endpoint. */
const GENERIC_RESET_RESPONSE = {
  status: true,
  message: "If this email exists in our system, check your email for the reset link",
};
const GENERIC_STATUS_RESPONSE = { status: true };
const RESERVED_RESPONSES: Record<string, unknown> = {
  "/sign-in/magic-link": GENERIC_STATUS_RESPONSE,
  "/send-verification-email": GENERIC_STATUS_RESPONSE,
  "/request-password-reset": GENERIC_RESET_RESPONSE,
  "/forget-password": GENERIC_RESET_RESPONSE,
};

/**
 * Builds a Better Auth instance. Kept as a factory (instead of a singleton)
 * so tests can point it at an isolated database and a capturing email
 * sender; `instance.ts` wires the one used at runtime from the environment.
 */
export function createAuth(options: CreateAuthOptions) {
  const google =
    options.googleClientId && options.googleClientSecret
      ? { clientId: options.googleClientId, clientSecret: options.googleClientSecret }
      : undefined;

  // Service accounts (the per-negocio Bot, `bot+<id>@turnia.invalid`) never go through any auth flow: no
  // mail, no session, no account linking, no registration. Answers stay identical to those for an unknown
  // email so the reservation is not observable. See packages/db README ("Identidad del bot").
  const emailDeUsuario = async (userId: string): Promise<string | undefined> => {
    const [fila] = await options.db
      .select({ email: schema.usuario.email })
      .from(schema.usuario)
      .where(eq(schema.usuario.id, userId))
      .limit(1);
    return fila?.email;
  };
  const rechazarSiReservado = async (userId: string) => {
    if (esEmailReservado(await emailDeUsuario(userId))) {
      throw new APIError("FORBIDDEN", { message: "Forbidden" });
    }
  };

  const base = drizzleAdapter(options.db, {
    provider: "pg",
    schema: {
      usuario: schema.usuario,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
    },
  });
  // `databaseHooks.user.update.before` does not know WHICH user is being updated, so a reserved user's
  // emailVerified/name/image could still change. Every update of a `user` row (also inside transactions) is
  // checked here instead, by the rows it targets.
  type Adapter = ReturnType<typeof base>;
  const vetarUpdate = async (a: Adapter, where: Parameters<Adapter["findMany"]>[0]["where"]) => {
    const filas = await a.findMany<{ email?: string }>({ model: "user", where, limit: 50 });
    if (filas.some((f) => esEmailReservado(f.email))) {
      throw new APIError("FORBIDDEN", { message: "Forbidden" });
    }
  };
  const protegido = (a: Adapter): Adapter => ({
    ...a,
    update: async (args) => {
      if (args.model === "user") await vetarUpdate(a, args.where);
      return a.update(args);
    },
    updateMany: async (args) => {
      if (args.model === "user") await vetarUpdate(a, args.where);
      return a.updateMany(args);
    },
    transaction: (cb) => a.transaction((trx) => cb(protegido(trx as Adapter) as typeof trx)),
  });
  const database = (opts: Parameters<typeof base>[0]) => protegido(base(opts));

  return betterAuth({
    secret: options.secret,
    baseURL: options.baseURL,
    trustedOrigins: options.trustedOrigins,
    database,
    // `generateId: false` lets single-use tokens (magic link, password
    // reset) fall back to a base64url digest instead of a real uuid, which
    // fails against our uuid columns; `generateId: "uuid"` keeps those
    // digests uuid-shaped and, since the postgres adapter reports
    // `supportsUUIDs: true`, still leaves every other insert's id to the
    // column default (gen_random_uuid()), the same convention every other
    // table in @turnia/db follows.
    advanced: {
      database: { generateId: "uuid" },
      // Next.js route handlers have no socket IP, so the rate limiter can
      // only key on a header. Better Auth's default list is
      // ["x-forwarded-for"], which any direct client can set to an
      // arbitrary single value and pick its own rate-limit bucket. Trusting
      // only `clientIpHeader` (never "x-forwarded-for") closes that: a
      // client can still send that header, but the deployment's reverse
      // proxy must overwrite it before the request reaches Next.js (see
      // apps/web/README.md). With no header configured (dev/test without
      // AUTH_CLIENT_IP_HEADER), nothing is trusted and Better Auth falls
      // back to a fixed key (127.0.0.1) in test/dev, or a single shared
      // "untrusted" bucket otherwise — never a client-chosen value.
      ipAddress: {
        ipAddressHeaders: options.clientIpHeader ? [options.clientIpHeader] : [],
      },
    },
    user: {
      modelName: "usuario",
      fields: { name: "nombre" },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      requireEmailVerification: true,
      autoSignIn: false,
      sendResetPassword: async ({ user, url }) => {
        if (esEmailReservado(user.email)) return;
        await options.emailSender.sendEmail({ to: user.email, ...resetPasswordEmail(url) });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      // Sign-in with the right password but an unverified email silently
      // resends the verification email (Better Auth's built-in behavior)
      // before responding, so a legitimate user can still recover; this
      // request already went through the normal per-IP rate limiter above.
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        if (esEmailReservado(user.email)) return;
        await options.emailSender.sendEmail({ to: user.email, ...verificationEmail(url) });
      },
    },
    // Memory storage: a single Next.js instance today, so there is no shared
    // state to coordinate. Revisit (storage: "database") once the app runs
    // on more than one instance, where an in-memory counter per process
    // would under-count and let more requests through than configured.
    rateLimit: {
      // Better Auth only rate-limits in production by default; auth
      // endpoints need it in every environment.
      enabled: true,
      window: options.rateLimit?.window ?? 60,
      max: options.rateLimit?.max ?? 5,
      storage: "memory",
    },
    socialProviders: google ? { google } : undefined,
    plugins: [
      magicLink({
        sendMagicLink: async ({ email, url }) => {
          if (esEmailReservado(email)) return;
          await options.emailSender.sendEmail({ to: email, ...magicLinkEmail(url) });
        },
      }),
      ...(options.extraPlugins ?? []),
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const email = (ctx.body as { email?: unknown } | undefined)?.email;
        if (!esEmailReservado(email)) return;
        if (ctx.path === "/sign-in/email") {
          // Same cost and same answer as an unknown email.
          await ctx.context.password.hash("turnia-reserved-email");
          throw new APIError("UNAUTHORIZED", {
            code: "INVALID_EMAIL_OR_PASSWORD",
            message: "Invalid email or password",
          });
        }
        const generic = RESERVED_RESPONSES[ctx.path];
        if (generic !== undefined) return ctx.json(generic);
        return;
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            // Registration of a reserved address is vetoed (403: sign-up answers like for an existing email).
            if (esEmailReservado(user.email))
              throw new APIError("FORBIDDEN", { message: "Forbidden" });
            return { data: { ...user, email: user.email.toLowerCase() } };
          },
        },
        update: {
          before: async (user) => {
            if (esEmailReservado(user.email))
              throw new APIError("FORBIDDEN", { message: "Forbidden" });
            return typeof user.email === "string"
              ? { data: { ...user, email: user.email.toLowerCase() } }
              : undefined;
          },
        },
      },
      // Defense in depth: even with a valid token/password, a service account never gets a session,
      // and no credential/OAuth account can be attached to it.
      session: {
        create: { before: async (session) => rechazarSiReservado(session.userId) },
      },
      account: {
        create: { before: async (account) => rechazarSiReservado(account.userId) },
      },
    },
  });
}
