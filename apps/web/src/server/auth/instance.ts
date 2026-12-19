import { createEmailSenderFromEnv } from "@turnia/core";
import { createDb, getAuthDatabaseUrl } from "@turnia/db";
import { nextCookies } from "better-auth/next-js";
import { createAuth } from "./config";

const DEV_SECRET = "dev-only-not-a-secret-turnia-better-auth";

function getSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (secret) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new Error("BETTER_AUTH_SECRET must be set in production");
  }
  return DEV_SECRET;
}

function getBaseUrl(): string {
  return process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
}

function getTrustedOrigins(): string[] | undefined {
  const origins = process.env.BETTER_AUTH_TRUSTED_ORIGINS;
  return origins ? origins.split(",").map((origin) => origin.trim()) : undefined;
}

function getClientIpHeader(): string | undefined {
  const header = process.env.AUTH_CLIENT_IP_HEADER;
  if (header) return header;
  if (process.env.NODE_ENV === "production") {
    throw new Error("AUTH_CLIENT_IP_HEADER must be set in production");
  }
  return undefined;
}

let cached: ReturnType<typeof createAuth> | undefined;

/** The Better Auth instance used by API routes and server components. */
export function getAuth() {
  if (!cached) {
    const { db } = createDb(getAuthDatabaseUrl());
    cached = createAuth({
      db,
      secret: getSecret(),
      baseURL: getBaseUrl(),
      trustedOrigins: getTrustedOrigins(),
      emailSender: createEmailSenderFromEnv(),
      googleClientId: process.env.GOOGLE_CLIENT_ID,
      googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
      clientIpHeader: getClientIpHeader(),
      // Writes Set-Cookie via next/headers; only works inside a Next.js
      // request context (route handler / server action), which is the only
      // place this cached instance is ever invoked at runtime.
      extraPlugins: [nextCookies()],
    });
  }
  return cached;
}
