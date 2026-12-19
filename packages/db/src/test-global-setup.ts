import { Pool } from "pg";
import { getDatabaseUrl } from "./client.js";

/**
 * Roles are cluster-wide in Postgres, but each integration test file migrates
 * its own database in parallel. Migration 0001 creates `turnia_app` with a
 * check-then-create block, so two files migrating at once on a cluster where
 * the role does not exist yet race and one fails with a duplicate key on
 * pg_authid. Creating the role once, before any test file runs, makes that
 * block a no-op during the tests. Production runs a single migrator, so the
 * migration itself is unaffected.
 */
export default async function setup(): Promise<void> {
  const pool = new Pool({ connectionString: getDatabaseUrl() });
  try {
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'turnia_app') THEN
          CREATE ROLE turnia_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END
      $$;
    `);
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'turnia_auth') THEN
          CREATE ROLE turnia_auth NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END
      $$;
    `);
  } finally {
    await pool.end();
  }
}
