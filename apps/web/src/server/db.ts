import { createDb } from "@turnia/db";

let cached: ReturnType<typeof createDb>["db"] | undefined;

/**
 * Application database, connected as the `turnia_app` login role through
 * DATABASE_URL (see packages/db/README.md). Every query goes through
 * withUsuario/withTenant so RLS scopes it; never use the auth pool here.
 */
export function getAppDb() {
  if (!cached) {
    cached = createDb().db;
  }
  return cached;
}
