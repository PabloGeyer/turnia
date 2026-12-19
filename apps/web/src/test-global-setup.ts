import { getDatabaseUrl } from "@turnia/db";
import { Pool } from "pg";

/**
 * Same race as packages/db/src/test-global-setup.ts: roles are cluster-wide,
 * but test files migrate their own database in parallel, so the
 * check-then-create block in the migrations can race. Create both roles
 * once, before any test file runs.
 */
export default async function setup(): Promise<void> {
  const pool = new Pool({ connectionString: getDatabaseUrl() });
  try {
    for (const role of ["turnia_app", "turnia_auth"]) {
      await pool.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
            CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
          END IF;
        END
        $$;
      `);
    }
  } finally {
    await pool.end();
  }
}
