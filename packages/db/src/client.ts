import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";
import * as schema from "./schema.js";

const DEFAULT_LOCAL_DATABASE_URL = "postgres://turnia:turnia@localhost:5432/turnia";

export function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url) return url;
  if (process.env.NODE_ENV === "production") {
    throw new Error("DATABASE_URL must be set in production");
  }
  return DEFAULT_LOCAL_DATABASE_URL;
}

/**
 * Connection string of the migrator login (`pnpm db:migrate`, the `migrate` job of docker-compose.prod.yml):
 * the role that OWNS the schema (tables, enum types, functions) and may create `btree_gist`, see
 * scripts/bootstrap-roles.sql. Production never falls back to DATABASE_URL: that login is the app's
 * (`turnia_app`) and cannot migrate. Outside production it falls back to DATABASE_URL (the local superuser).
 */
export function getMigratorDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.MIGRATOR_DATABASE_URL;
  if (url) return url;
  if (env.NODE_ENV === "production") {
    throw new Error("MIGRATOR_DATABASE_URL must be set in production");
  }
  return env.DATABASE_URL || DEFAULT_LOCAL_DATABASE_URL;
}

/**
 * Connection string for the auth server (Better Auth), which runs as the
 * `turnia_auth` role (see packages/db/README.md) instead of `turnia_app`.
 * In development/test it is acceptable to fall back to the local migrator
 * superuser URL, which already has unrestricted access; production must set
 * AUTH_DATABASE_URL to a login role granted `turnia_auth` explicitly.
 */
export function getAuthDatabaseUrl(): string {
  const url = process.env.AUTH_DATABASE_URL;
  if (url) return url;
  if (process.env.NODE_ENV === "production") {
    throw new Error("AUTH_DATABASE_URL must be set in production");
  }
  return getDatabaseUrl();
}

const RESET_TENANT_GUCS_SQL =
  "select set_config('app.usuario_id', '', false), set_config('app.negocio_id', '', false)";

export function createDb(
  connectionString: string = getDatabaseUrl(),
  poolOptions: Omit<PoolConfig, "connectionString"> = {},
) {
  const pool = new Pool({ ...poolOptions, connectionString });
  // node-postgres pools crash the process on an unhandled 'error' event from
  // an idle client (e.g. the server terminating a connection with FATAL
  // 57P01). Logging and swallowing it here is required, not optional: without
  // a listener, EventEmitter re-throws as an uncaught exception.
  pool.on("error", (err) => {
    console.error("[@turnia/db] unexpected idle client error", err.message);
  });
  // Defense in depth: withTenant/withUsuario only ever set these GUCs
  // transaction-local (set_config(..., true)), which Postgres resets on
  // commit/rollback. This hook additionally clears them session-wide when a
  // client is returned to the pool, so a future session-level set_config
  // call elsewhere can never leak a tenant context into the next checkout.
  pool.on("release", (err, client) => {
    if (err) return;
    client.query(RESET_TENANT_GUCS_SQL).catch(() => {});
  });
  return { db: drizzle(pool, { schema }), pool };
}
