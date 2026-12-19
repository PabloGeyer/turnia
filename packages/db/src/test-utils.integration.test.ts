import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import { tolerateForcedTermination } from "./test-utils.js";

const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replaceAll("-", "")}`;
let adminPool: Pool;

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

beforeAll(async () => {
  adminPool = new Pool({ connectionString: adminUrl });
  await adminPool.query(`create database "${testDbName}"`);
});

afterAll(async () => {
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

it("an idle pooled client killed by DROP DATABASE ... WITH (FORCE) does not raise an unhandled error", async () => {
  const pool = tolerateForcedTermination(
    new Pool({ connectionString: withDatabase(adminUrl, testDbName), idleTimeoutMillis: 0 }),
  );
  const client = await pool.connect();
  await client.query("select 1");
  client.release(); // keep it idle in the pool

  const terminated = new Promise<void>((resolve) => client.once("error", () => resolve()));
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await terminated;
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(pool.idleCount).toBe(0);
  await pool.end();
});
