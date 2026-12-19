import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, getDatabaseUrl } from "./client.js";
import { tolerateForcedTermination } from "./test-utils.js";

const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;

function withDatabase(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

let adminPool: Pool;

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
}, 30_000);

afterAll(async () => {
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
}, 30_000);

describe("createDb pool error handling", () => {
  it("does not crash the process when the server terminates an idle client", async () => {
    const { pool } = createDb(withDatabase(adminUrl, testDbName), { max: 1 });

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);

    try {
      const client = await pool.connect();
      const pidResult = await client.query("select pg_backend_pid() as pid");
      const pid = pidResult.rows[0]?.pid as number;
      client.release();

      await adminPool.query("select pg_terminate_backend($1)", [pid]);
      // Give the pool's 'error' listener a tick to run; without it, the
      // termination surfaces as an unhandled 'error' event and crashes.
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(uncaught).toHaveLength(0);

      // The pool recovers: a subsequent query still works.
      const { rows } = await pool.query("select 1 as ok");
      expect(rows[0]?.ok).toBe(1);
    } finally {
      process.off("uncaughtException", onUncaught);
      await pool.end();
    }
  }, 15_000);
});
