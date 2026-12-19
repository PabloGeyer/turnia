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

const RESET_TENANT_GUCS_SQL =
  "select set_config('app.usuario_id', '', false), set_config('app.negocio_id', '', false)";

export function createDb(
  connectionString: string = getDatabaseUrl(),
  poolOptions: Omit<PoolConfig, "connectionString"> = {},
) {
  const pool = new Pool({ ...poolOptions, connectionString });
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
