import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, getDatabaseUrl } from "./client.js";
import * as schema from "./schema.js";
import { assertUuid, withTenant, withUsuario } from "./tenant.js";
import { tolerateForcedTermination } from "./test-utils.js";

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const appRoleName = `turnia_test_login_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const appRolePassword = randomBytes(24).toString("hex");

function withDatabase(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function withCredentials(url: string, username: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = username;
  parsed.password = password;
  return parsed.toString();
}

let adminPool: Pool;
let adminDbPool: Pool;
let adminDb: ReturnType<typeof drizzle<typeof schema>>;
let appPool: Pool;
let appDb: ReturnType<typeof drizzle<typeof schema>>;

let dbUrl = "";
let alice = "";
let bob = "";
let staff = "";
let negocioA = "";
let negocioB = "";

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);

  dbUrl = withDatabase(adminUrl, testDbName);
  adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  adminDb = drizzle(adminDbPool, { schema });
  await migrate(adminDb, { migrationsFolder });

  await adminDbPool.query(
    `create role "${appRoleName}" login password '${appRolePassword}' nosuperuser`,
  );
  await adminDbPool.query(`grant turnia_app to "${appRoleName}"`);

  appPool = tolerateForcedTermination(
    new Pool({
      connectionString: withCredentials(dbUrl, appRoleName, appRolePassword),
      max: 1,
    }),
  );
  appDb = drizzle(appPool, { schema });

  const [aliceRow] = await adminDb
    .insert(schema.usuario)
    .values({ email: `alice-${randomUUID()}@turnia.test`, nombre: "Alice" })
    .returning();
  const [bobRow] = await adminDb
    .insert(schema.usuario)
    .values({ email: `bob-${randomUUID()}@turnia.test`, nombre: "Bob" })
    .returning();
  const [staffRow] = await adminDb
    .insert(schema.usuario)
    .values({ email: `staff-${randomUUID()}@turnia.test`, nombre: "Staff" })
    .returning();
  if (!aliceRow || !bobRow || !staffRow) throw new Error("insert returned no row");
  alice = aliceRow.id;
  bob = bobRow.id;
  staff = staffRow.id;

  const [negocioARow] = await adminDb
    .insert(schema.negocio)
    .values({ nombre: "Peluquería A", rubro: "peluqueria" })
    .returning();
  const [negocioBRow] = await adminDb
    .insert(schema.negocio)
    .values({ nombre: "Barbería B", rubro: "barberia" })
    .returning();
  if (!negocioARow || !negocioBRow) throw new Error("insert returned no row");
  negocioA = negocioARow.id;
  negocioB = negocioBRow.id;

  await adminDb.insert(schema.membresia).values([
    { usuarioId: alice, negocioId: negocioA, rol: "owner" },
    { usuarioId: bob, negocioId: negocioB, rol: "owner" },
    { usuarioId: staff, negocioId: negocioA, rol: "staff" },
  ]);
}, 30_000);

afterAll(async () => {
  await appPool.end();
  await adminDbPool.query(`revoke turnia_app from "${appRoleName}"`);
  await adminDbPool.query(`drop role "${appRoleName}"`);
  await adminDbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
}, 30_000);

describe("multi-tenant row level security", () => {
  it("tenant A cannot SELECT negocio/membresia rows of tenant B", async () => {
    await withTenant(appDb, { usuarioId: alice, negocioId: negocioA }, async (tx) => {
      const negocios = await tx
        .select()
        .from(schema.negocio)
        .where(eq(schema.negocio.id, negocioB));
      expect(negocios).toHaveLength(0);

      const membresias = await tx
        .select()
        .from(schema.membresia)
        .where(eq(schema.membresia.negocioId, negocioB));
      expect(membresias).toHaveLength(0);
    });
  });

  it("a non-member cannot read negocio/membresia of a business by only setting app.negocio_id to it (S5)", async () => {
    await withTenant(appDb, { usuarioId: alice, negocioId: negocioB }, async (tx) => {
      const negocios = await tx
        .select()
        .from(schema.negocio)
        .where(eq(schema.negocio.id, negocioB));
      expect(negocios).toHaveLength(0);
      const membresias = await tx
        .select()
        .from(schema.membresia)
        .where(eq(schema.membresia.negocioId, negocioB));
      expect(membresias).toHaveLength(0);
    });
  });

  it("a non-member with active tenant B still cannot UPDATE or DELETE B (S5, write side)", async () => {
    await withTenant(appDb, { usuarioId: alice, negocioId: negocioB }, async (tx) => {
      const updateResult = await tx.execute(
        sql`update negocio set nombre = 'hijacked-by-non-member' where id = ${negocioB}`,
      );
      expect(updateResult.rowCount).toBe(0);

      const deleteResult = await tx.execute(sql`delete from negocio where id = ${negocioB}`);
      expect(deleteResult.rowCount).toBe(0);
    });

    const [untouchedNegocio] = await adminDb
      .select()
      .from(schema.negocio)
      .where(eq(schema.negocio.id, negocioB));
    expect(untouchedNegocio?.nombre).toBe("Barbería B");
  });

  it("tenant A cannot UPDATE or DELETE negocio/membresia rows of tenant B, and B is unchanged", async () => {
    await withTenant(appDb, { usuarioId: alice, negocioId: negocioA }, async (tx) => {
      const updateResult = await tx.execute(
        sql`update negocio set nombre = 'hijacked' where id = ${negocioB}`,
      );
      expect(updateResult.rowCount).toBe(0);

      const deleteResult = await tx.execute(
        sql`delete from membresia where negocio_id = ${negocioB}`,
      );
      expect(deleteResult.rowCount).toBe(0);
    });

    const [untouchedNegocio] = await adminDb
      .select()
      .from(schema.negocio)
      .where(eq(schema.negocio.id, negocioB));
    expect(untouchedNegocio?.nombre).toBe("Barbería B");

    const bobMembresias = await adminDb
      .select()
      .from(schema.membresia)
      .where(eq(schema.membresia.negocioId, negocioB));
    expect(bobMembresias).toHaveLength(1);
  });

  it("without any tenant context, SELECT on negocio/membresia/usuario returns no rows and writes affect 0 rows", async () => {
    const negocios = await appPool.query("select * from negocio");
    expect(negocios.rowCount).toBe(0);

    const membresias = await appPool.query("select * from membresia");
    expect(membresias.rowCount).toBe(0);

    const usuarios = await appPool.query("select * from usuario");
    expect(usuarios.rowCount).toBe(0);

    const updateResult = await appPool.query(
      `update negocio set nombre = 'hijacked' where id = $1`,
      [negocioA],
    );
    expect(updateResult.rowCount).toBe(0);

    const [stillOriginal] = (
      await adminDb.select().from(schema.negocio).where(eq(schema.negocio.id, negocioA))
    ).map((row) => row.nombre);
    expect(stillOriginal).toBe("Peluquería A");
  });

  it("a user cannot insert a membresia for a negocio they don't own", async () => {
    await withTenant(appDb, { usuarioId: bob, negocioId: negocioA }, async (tx) => {
      await expect(
        tx.insert(schema.membresia).values({
          usuarioId: bob,
          negocioId: negocioA,
          rol: "owner",
        }),
      ).rejects.toThrow();
    });

    const rows = await adminDb
      .select()
      .from(schema.membresia)
      .where(eq(schema.membresia.usuarioId, bob));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.negocioId).toBe(negocioB);
  });

  it("staff (non-owner) cannot update/delete the negocio nor add members", async () => {
    await withTenant(appDb, { usuarioId: staff, negocioId: negocioA }, async (tx) => {
      const updateResult = await tx.execute(
        sql`update negocio set nombre = 'staff-edit' where id = ${negocioA}`,
      );
      expect(updateResult.rowCount).toBe(0);

      const deleteResult = await tx.execute(sql`delete from negocio where id = ${negocioA}`);
      expect(deleteResult.rowCount).toBe(0);

      await expect(
        tx.insert(schema.membresia).values({
          usuarioId: randomUUID(),
          negocioId: negocioA,
          rol: "staff",
        }),
      ).rejects.toThrow();
    });

    const [negocio] = await adminDb
      .select()
      .from(schema.negocio)
      .where(eq(schema.negocio.id, negocioA));
    expect(negocio?.nombre).toBe("Peluquería A");
  });

  it("crear_negocio creates a negocio and an owner membresia atomically", async () => {
    let createdId = "";
    await withUsuario(appDb, bob, async (tx) => {
      const result = await tx.execute<{ crear_negocio: string }>(
        sql`select crear_negocio('Consultorio Nuevo', 'salud') as crear_negocio`,
      );
      const row = result.rows[0];
      if (!row) throw new Error("crear_negocio returned no row");
      createdId = row.crear_negocio;
    });

    expect(createdId).toMatch(/^[0-9a-f-]{36}$/i);

    const [membresia] = await adminDb
      .select()
      .from(schema.membresia)
      .where(eq(schema.membresia.negocioId, createdId));
    expect(membresia).toMatchObject({ usuarioId: bob, negocioId: createdId, rol: "owner" });
  });

  it("crear_negocio fails without app.usuario_id set", async () => {
    await expect(appPool.query(`select crear_negocio('Sin Usuario', 'otro')`)).rejects.toThrow();
  });

  it("direct INSERT into negocio as turnia_app is rejected", async () => {
    await expect(
      appPool.query(`insert into negocio (nombre, rubro) values ('directo', 'otro')`),
    ).rejects.toThrow();
  });

  it("turnia_app cannot bypass RLS and is not the owner of the tables", async () => {
    const { rows } = await adminDbPool.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      "select rolbypassrls, rolsuper from pg_roles where rolname = 'turnia_app'",
    );
    expect(rows[0]?.rolbypassrls).toBe(false);
    expect(rows[0]?.rolsuper).toBe(false);

    const { rows: tables } = await adminDbPool.query<{ tableowner: string }>(
      "select tableowner from pg_tables where schemaname = 'public' and tablename in ('negocio', 'membresia', 'usuario')",
    );
    for (const table of tables) {
      expect(table.tableowner).not.toBe("turnia_app");
      expect(table.tableowner).not.toBe(appRoleName);
    }
  });

  it("withUsuario lists only the businesses the user belongs to", async () => {
    const negocios = await withUsuario(appDb, alice, async (tx) =>
      tx.select().from(schema.negocio),
    );
    expect(negocios.map((n) => n.id)).toEqual([negocioA]);
  });

  it("settings are transaction-local: a later query on the same connection sees no tenant", async () => {
    await withTenant(appDb, { usuarioId: alice, negocioId: negocioA }, async (tx) => {
      const [visible] = await tx
        .select()
        .from(schema.negocio)
        .where(eq(schema.negocio.id, negocioA));
      expect(visible?.id).toBe(negocioA);
    });

    const after = await appPool.query(
      "select nullif(current_setting('app.negocio_id', true), '') as value",
    );
    expect(after.rows[0]?.value).toBeNull();

    const negocios = await appPool.query("select * from negocio");
    expect(negocios.rowCount).toBe(0);
  });

  it("a session-level set_config on one checkout does not leak to the next checkout from the pool", async () => {
    const { pool: singleClientPool } = createDb(
      withCredentials(dbUrl, appRoleName, appRolePassword),
      {
        max: 1,
      },
    );
    try {
      await singleClientPool.query("select set_config('app.negocio_id', $1, false)", [negocioA]);

      const leaked = await singleClientPool.query(
        "select nullif(current_setting('app.negocio_id', true), '') as value",
      );
      expect(leaked.rows[0]?.value).toBeNull();
    } finally {
      await singleClientPool.end();
    }
  });

  it("rejects non-UUID ids before reaching SQL", async () => {
    expect(() => assertUuid("not-a-uuid", "negocioId")).toThrow();
    await expect(
      withTenant(appDb, { usuarioId: alice, negocioId: "not-a-uuid" }, async () => {
        throw new Error("should not run");
      }),
    ).rejects.toThrow(/valid UUID/);
    await expect(
      withUsuario(appDb, "not-a-uuid", async () => {
        throw new Error("should not run");
      }),
    ).rejects.toThrow(/valid UUID/);
  });
});
