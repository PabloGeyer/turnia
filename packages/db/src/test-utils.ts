import { Pool } from "pg";

/** Postgres SQLSTATE raised on a backend killed by an administrator, e.g. DROP DATABASE ... WITH (FORCE). */
const ADMIN_SHUTDOWN = "57P01";

/**
 * Test pools are torn down with DROP DATABASE ... WITH (FORCE), which can kill a
 * backend that pg still keeps as an idle client. pg then emits 'error' on the
 * pool, and an unlistened 'error' becomes an unhandled exception that fails the
 * whole Vitest run. Expected terminations are ignored; anything else is
 * rethrown asynchronously so real problems still surface.
 */
export function tolerateForcedTermination<T extends Pool>(pool: T): T {
  pool.on("error", (error: Error & { code?: string }) => {
    if (error.code === ADMIN_SHUTDOWN) return;
    queueMicrotask(() => {
      throw error;
    });
  });
  return pool;
}

/** Arbitrary constant key shared by every process that creates the test roles. */
const TEST_ROLES_LOCK_KEY = 7_340_219;

/**
 * Creates the cluster-wide roles the migrations expect, once, before any test
 * database is migrated. Roles live at cluster level, and Turborepo runs the
 * test suites of several packages at the same time, so two global setups can
 * run concurrently: a transaction-scoped advisory lock serializes them and the
 * check-then-create becomes safe. Production runs a single migrator.
 */
export async function ensureTestRoles(connectionString: string): Promise<void> {
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1)", [TEST_ROLES_LOCK_KEY]);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'turnia_app') THEN
          CREATE ROLE turnia_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'turnia_auth') THEN
          CREATE ROLE turnia_auth NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'turnia_worker') THEN
          CREATE ROLE turnia_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END
      $$;
    `);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}
