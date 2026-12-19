import type { Pool } from "pg";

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
