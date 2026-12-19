import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;

function withDatabase(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

let adminPool: Pool;
let pool: Pool;
let db: ReturnType<typeof drizzle<typeof schema>>;

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);

  pool = tolerateForcedTermination(
    new Pool({ connectionString: withDatabase(adminUrl, testDbName) }),
  );
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder });
}, 30_000);

afterAll(async () => {
  await pool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
}, 30_000);

describe("@turnia/db schema", () => {
  it("applies migrations and creates the usuario, negocio and membresia tables", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
    );
    const tableNames = rows.map((row) => row.table_name);
    expect(tableNames).toEqual(expect.arrayContaining(["usuario", "negocio", "membresia"]));
  });

  it("creates a usuario, negocio and membresia and reads them back", async () => {
    const [usuario] = await db
      .insert(schema.usuario)
      .values({ email: `owner-${randomUUID()}@turnia.test`, nombre: "Ana" })
      .returning();
    const [negocio] = await db
      .insert(schema.negocio)
      .values({ nombre: "Peluquería Ana", rubro: "peluqueria" })
      .returning();

    if (!usuario || !negocio) throw new Error("insert returned no row");

    await db
      .insert(schema.membresia)
      .values({ usuarioId: usuario.id, negocioId: negocio.id, rol: "owner" });

    const [found] = await db
      .select()
      .from(schema.membresia)
      .where(eq(schema.membresia.usuarioId, usuario.id));

    expect(found).toMatchObject({ usuarioId: usuario.id, negocioId: negocio.id, rol: "owner" });
  });

  it("rejects a duplicate email regardless of case", async () => {
    const email = `dup-${randomUUID()}@turnia.test`;
    await db.insert(schema.usuario).values({ email });

    await expect(
      db.insert(schema.usuario).values({ email: email.toUpperCase() }),
    ).rejects.toThrow();
  });

  it("rejects a duplicate membership for the same usuario and negocio", async () => {
    const [usuario] = await db
      .insert(schema.usuario)
      .values({ email: `member-${randomUUID()}@turnia.test` })
      .returning();
    const [negocio] = await db
      .insert(schema.negocio)
      .values({ nombre: "Barbería X", rubro: "barberia" })
      .returning();
    if (!usuario || !negocio) throw new Error("insert returned no row");

    await db
      .insert(schema.membresia)
      .values({ usuarioId: usuario.id, negocioId: negocio.id, rol: "owner" });

    await expect(
      db
        .insert(schema.membresia)
        .values({ usuarioId: usuario.id, negocioId: negocio.id, rol: "staff" }),
    ).rejects.toThrow();
  });

  it("rejects an invalid rol value", async () => {
    const [usuario] = await db
      .insert(schema.usuario)
      .values({ email: `rol-${randomUUID()}@turnia.test` })
      .returning();
    const [negocio] = await db
      .insert(schema.negocio)
      .values({ nombre: "Consultorio Y", rubro: "salud" })
      .returning();
    if (!usuario || !negocio) throw new Error("insert returned no row");

    await expect(
      pool.query("insert into membresia (usuario_id, negocio_id, rol) values ($1, $2, 'admin')", [
        usuario.id,
        negocio.id,
      ]),
    ).rejects.toThrow();
  });

  it("cascades the delete of a negocio to its membresías", async () => {
    const [usuario] = await db
      .insert(schema.usuario)
      .values({ email: `cascade-${randomUUID()}@turnia.test` })
      .returning();
    const [negocio] = await db
      .insert(schema.negocio)
      .values({ nombre: "Spa Z", rubro: "spa" })
      .returning();
    if (!usuario || !negocio) throw new Error("insert returned no row");

    await db
      .insert(schema.membresia)
      .values({ usuarioId: usuario.id, negocioId: negocio.id, rol: "owner" });

    await db.delete(schema.negocio).where(eq(schema.negocio.id, negocio.id));

    const remaining = await db
      .select()
      .from(schema.membresia)
      .where(eq(schema.membresia.negocioId, negocio.id));
    expect(remaining).toHaveLength(0);
  });

  it("rejects a membresia referencing a non-existent negocio and leaves counts unchanged", async () => {
    const [usuario] = await db
      .insert(schema.usuario)
      .values({ email: `fk-${randomUUID()}@turnia.test` })
      .returning();
    if (!usuario) throw new Error("insert returned no row");

    const [before] = await db.select({ count: sql<number>`count(*)::int` }).from(schema.membresia);

    await expect(
      db
        .insert(schema.membresia)
        .values({ usuarioId: usuario.id, negocioId: randomUUID(), rol: "owner" }),
    ).rejects.toThrow();

    const [after] = await db.select({ count: sql<number>`count(*)::int` }).from(schema.membresia);
    expect(after?.count).toBe(before?.count);
  });
});
