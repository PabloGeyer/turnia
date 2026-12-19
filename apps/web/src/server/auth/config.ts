import type { EmailSender } from "@turnia/core";
import { schema } from "@turnia/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { magicLink } from "better-auth/plugins/magic-link";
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

  return betterAuth({
    secret: options.secret,
    baseURL: options.baseURL,
    trustedOrigins: options.trustedOrigins,
    database: drizzleAdapter(options.db, {
      provider: "pg",
      schema: {
        usuario: schema.usuario,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
      },
    }),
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
          await options.emailSender.sendEmail({ to: email, ...magicLinkEmail(url) });
        },
      }),
      ...(options.extraPlugins ?? []),
    ],
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: { ...user, email: user.email.toLowerCase() },
          }),
        },
        update: {
          before: async (user) =>
            typeof user.email === "string"
              ? { data: { ...user, email: user.email.toLowerCase() } }
              : undefined,
        },
      },
    },
  });
}
