import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { getDatabaseUrl } from "./client.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

/*
 * Shared setup of the Fase 5 integration tests: a throwaway database migrated 0000 -> latest, an
 * admin pool (migrator, superuser in dev) and two login roles that are members of `turnia_app`
 * and `turnia_worker`, exactly like production. Only used by tests (excluded from the build).
 */

export const migrationsFolder = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../drizzle",
);

export type Db = ReturnType<typeof drizzle<typeof schema>>;

const conBase = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};
const conCredenciales = (url: string, user: string, pass: string) => {
  const u = new URL(url);
  u.username = user;
  u.password = pass;
  return u.toString();
};

export interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
}

export interface Entorno {
  adminPool: Pool;
  appDb: Db;
  workerDb: Db;
  appPool: Pool;
  workerPool: Pool;
  q: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
  /** Raw pools as the two roles, to test grants and policies with plain SQL. */
  asApp: (
    negocioId: string,
    usuarioId: string,
  ) => (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
  asWorker: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
  crearTenant: () => Promise<Tenant>;
  cerrar: () => Promise<void>;
}

export async function crearEntorno(): Promise<Entorno> {
  const adminUrl = getDatabaseUrl();
  const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
  const sufijo = randomUUID().replace(/-/g, "").slice(0, 16);
  const appRole = `turnia_h_app_${sufijo}`;
  const workerRole = `turnia_h_worker_${sufijo}`;
  const password = randomBytes(24).toString("hex");

  const adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
  const dbUrl = conBase(adminUrl, testDbName);
  const adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  await migrate(drizzle(adminDbPool, { schema }), { migrationsFolder });
  for (const [rol, grupo] of [
    [appRole, "turnia_app"],
    [workerRole, "turnia_worker"],
  ] as const) {
    await adminDbPool.query(`create role "${rol}" login password '${password}' nosuperuser`);
    await adminDbPool.query(`grant ${grupo} to "${rol}"`);
  }
  const appPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, appRole, password), max: 8 }),
  );
  const workerPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, workerRole, password), max: 8 }),
  );

  const q = async (text: string, params: unknown[] = []) =>
    (await adminDbPool.query(text, params)).rows as Record<string, unknown>[];

  const asApp =
    (negocioId: string, usuarioId: string) =>
    async (text: string, params: unknown[] = []) => {
      const client = await appPool.connect();
      try {
        await client.query("begin");
        await client.query(
          "select set_config('app.usuario_id', $1, true), set_config('app.negocio_id', $2, true)",
          [usuarioId, negocioId],
        );
        const r = await client.query(text, params);
        await client.query("commit");
        return r.rows as Record<string, unknown>[];
      } catch (error) {
        await client.query("rollback").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    };
  const asWorker = async (text: string, params: unknown[] = []) =>
    (await workerPool.query(text, params)).rows as Record<string, unknown>[];

  const crearTenant = async (): Promise<Tenant> => {
    const owner = randomUUID();
    const staff = randomUUID();
    const negocioId = randomUUID();
    await q("insert into usuario (id, email) values ($1, $2), ($3, $4)", [
      owner,
      `o-${owner}@turnia.test`,
      staff,
      `s-${staff}@turnia.test`,
    ]);
    await q("insert into negocio (id, nombre, rubro) values ($1, 'N', 'spa')", [negocioId]);
    await q(
      "insert into membresia (usuario_id, negocio_id, rol) values ($1, $3, 'owner'), ($2, $3, 'staff')",
      [owner, staff, negocioId],
    );
    return { negocioId, owner, staff };
  };

  return {
    adminPool: adminDbPool,
    appDb: drizzle(appPool, { schema }),
    workerDb: drizzle(workerPool, { schema }),
    appPool,
    workerPool,
    q,
    asApp,
    asWorker,
    crearTenant,
    cerrar: async () => {
      await appPool.end();
      await workerPool.end();
      await adminDbPool.query(`revoke turnia_app from "${appRole}"`);
      await adminDbPool.query(`revoke turnia_worker from "${workerRole}"`);
      await adminDbPool.query(`drop role "${appRole}"`);
      await adminDbPool.query(`drop role "${workerRole}"`);
      await adminDbPool.end();
      await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
      await adminPool.end();
    },
  };
}

export async function sqlstate(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code;
  }
  return undefined;
}

export async function constraintDe(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    const e = error as { constraint?: string; cause?: { constraint?: string } };
    return e.cause?.constraint ?? e.constraint;
  }
  return undefined;
}
