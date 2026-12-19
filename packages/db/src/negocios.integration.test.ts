import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import {
  crearNegocio,
  listarNegocios,
  NEGOCIO_NOMBRE_MAX,
  NEGOCIO_RUBRO_MAX,
  NegocioInvalidoError,
} from "./negocios.js";
import * as schema from "./schema.js";
import { withTenant } from "./tenant.js";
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

type Db = ReturnType<typeof drizzle<typeof schema>>;

let adminPool: Pool;
let adminDbPool: Pool;
let adminDb: Db;
let appPool: Pool;
let appDb: Db;
let appUrl = "";

async function nuevoUsuario(nombre: string): Promise<string> {
  const [row] = await adminDb
    .insert(schema.usuario)
    .values({ email: `${nombre.toLowerCase()}-${randomUUID()}@turnia.test`, nombre })
    .returning();
  if (!row) throw new Error("insert returned no row");
  return row.id;
}

async function contarNegocios(): Promise<number> {
  const [row] = await adminDb.select({ n: sql<number>`count(*)::int` }).from(schema.negocio);
  return row?.n ?? 0;
}

async function membresiaDe(usuarioId: string, negocioId: string) {
  const [row] = await adminDb
    .select()
    .from(schema.membresia)
    .where(
      and(eq(schema.membresia.usuarioId, usuarioId), eq(schema.membresia.negocioId, negocioId)),
    );
  return row;
}

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);

  const dbUrl = withDatabase(adminUrl, testDbName);
  appUrl = withCredentials(dbUrl, appRoleName, appRolePassword);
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
}, 30_000);

afterAll(async () => {
  await appPool.end();
  await adminDbPool.query(`revoke turnia_app from "${appRoleName}"`);
  await adminDbPool.query(`drop role "${appRoleName}"`);
  await adminDbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

describe("crearNegocio / listarNegocios", () => {
  it("creates a negocio with the caller as owner and lists it", async () => {
    const ana = await nuevoUsuario("Ana");

    const id = await crearNegocio(appDb, ana, {
      nombre: "  Peluquería Ana  ",
      rubro: " peluquería ",
    });

    expect(await membresiaDe(ana, id)).toMatchObject({ rol: "owner" });
    expect(await listarNegocios(appDb, ana)).toEqual([
      { id, nombre: "Peluquería Ana", rubro: "peluquería", rol: "owner" },
    ]);
  });

  it("lists only the caller's negocios, with their role, in creation order", async () => {
    const carla = await nuevoUsuario("Carla");
    const dario = await nuevoUsuario("Dario");

    const primero = await crearNegocio(appDb, carla, { nombre: "Primero", rubro: "barbería" });
    const ajeno = await crearNegocio(appDb, dario, { nombre: "Ajeno", rubro: "barbería" });
    const segundo = await crearNegocio(appDb, carla, { nombre: "Segundo", rubro: "consultorio" });
    await adminDb
      .insert(schema.membresia)
      .values({ usuarioId: carla, negocioId: ajeno, rol: "staff" });
    const otroAjeno = await crearNegocio(appDb, dario, { nombre: "Otro ajeno", rubro: "spa" });

    const lista = await listarNegocios(appDb, carla);

    expect(lista.map((n) => [n.id, n.rol])).toEqual([
      [primero, "owner"],
      [ajeno, "staff"],
      [segundo, "owner"],
    ]);
    expect(lista.map((n) => n.id)).not.toContain(otroAjeno);
  });

  it("returns an empty list for a usuario without negocios", async () => {
    const sinNegocios = await nuevoUsuario("Sin");
    expect(await listarNegocios(appDb, sinNegocios)).toEqual([]);
  });

  it.each([
    ["nombre", { nombre: "   ", rubro: "peluquería" }],
    ["nombre", { nombre: "x".repeat(NEGOCIO_NOMBRE_MAX + 1), rubro: "peluquería" }],
    ["nombre", { nombre: "Mal\u0000nombre", rubro: "peluquería" }],
    ["rubro", { nombre: "Bien", rubro: "" }],
    ["rubro", { nombre: "Bien", rubro: "y".repeat(NEGOCIO_RUBRO_MAX + 1) }],
  ] as const)("rejects an invalid %s and stores nothing", async (campo, input) => {
    const eva = await nuevoUsuario("Eva");
    const antes = await contarNegocios();

    const error = await crearNegocio(appDb, eva, input).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NegocioInvalidoError);
    expect((error as NegocioInvalidoError).campo).toBe(campo);
    expect(await contarNegocios()).toBe(antes);
    expect(await listarNegocios(appDb, eva)).toEqual([]);
  });

  it("accepts names at the maximum length", async () => {
    const fede = await nuevoUsuario("Fede");
    const nombre = "n".repeat(NEGOCIO_NOMBRE_MAX);
    const rubro = "r".repeat(NEGOCIO_RUBRO_MAX);

    const id = await crearNegocio(appDb, fede, { nombre, rubro });

    expect(await listarNegocios(appDb, fede)).toEqual([{ id, nombre, rubro, rol: "owner" }]);
  });

  it("rejects a malformed usuarioId before touching the database", async () => {
    const antes = await contarNegocios();
    await expect(crearNegocio(appDb, "no-es-uuid", { nombre: "X", rubro: "Y" })).rejects.toThrow(
      "usuarioId must be a valid UUID",
    );
    await expect(listarNegocios(appDb, "no-es-uuid")).rejects.toThrow(
      "usuarioId must be a valid UUID",
    );
    expect(await contarNegocios()).toBe(antes);
  });
});

describe("a negocio always keeps an owner", () => {
  it("the only owner cannot remove their own membership", async () => {
    const gabi = await nuevoUsuario("Gabi");
    const negocioId = await crearNegocio(appDb, gabi, { nombre: "Solo", rubro: "spa" });

    await expect(
      withTenant(appDb, { usuarioId: gabi, negocioId }, (tx) =>
        tx.execute(
          sql`delete from membresia where usuario_id = ${gabi} and negocio_id = ${negocioId}`,
        ),
      ),
    ).rejects.toThrow();

    expect(await membresiaDe(gabi, negocioId)).toMatchObject({ rol: "owner" });
  });

  it("the only owner cannot demote themselves to staff", async () => {
    const hugo = await nuevoUsuario("Hugo");
    const negocioId = await crearNegocio(appDb, hugo, { nombre: "Solo 2", rubro: "spa" });

    await expect(
      withTenant(appDb, { usuarioId: hugo, negocioId }, (tx) =>
        tx.execute(
          sql`update membresia set rol = 'staff' where usuario_id = ${hugo} and negocio_id = ${negocioId}`,
        ),
      ),
    ).rejects.toThrow();

    expect(await membresiaDe(hugo, negocioId)).toMatchObject({ rol: "owner" });
  });

  it("an owner can leave when another owner remains", async () => {
    const ines = await nuevoUsuario("Ines");
    const juan = await nuevoUsuario("Juan");
    const negocioId = await crearNegocio(appDb, ines, { nombre: "Dos dueños", rubro: "spa" });
    await withTenant(appDb, { usuarioId: ines, negocioId }, (tx) =>
      tx.insert(schema.membresia).values({ usuarioId: juan, negocioId, rol: "owner" }),
    );

    await withTenant(appDb, { usuarioId: ines, negocioId }, (tx) =>
      tx.execute(
        sql`delete from membresia where usuario_id = ${ines} and negocio_id = ${negocioId}`,
      ),
    );

    expect(await membresiaDe(ines, negocioId)).toBeUndefined();
    expect(await membresiaDe(juan, negocioId)).toMatchObject({ rol: "owner" });
  });

  it("two owners demoting each other concurrently cannot leave the negocio without owners", async () => {
    const olga = await nuevoUsuario("Olga");
    const pepe = await nuevoUsuario("Pepe");
    const negocioId = await crearNegocio(appDb, olga, { nombre: "Carrera", rubro: "spa" });
    await withTenant(appDb, { usuarioId: olga, negocioId }, (tx) =>
      tx.insert(schema.membresia).values({ usuarioId: pepe, negocioId, rol: "owner" }),
    );

    const pool = tolerateForcedTermination(new Pool({ connectionString: appUrl, max: 2 }));
    const s1 = await pool.connect();
    const s2 = await pool.connect();
    const demote = (actor: string, target: string): [string, string[]][] => [
      ["begin", []],
      [
        "select set_config('app.usuario_id', $1, true), set_config('app.negocio_id', $2, true)",
        [actor, negocioId],
      ],
      // Immediate checks widen the race window on purpose: each session
      // checks before the other one has committed.
      ["set constraints all immediate", []],
      [
        "update membresia set rol = 'staff' where usuario_id = $1 and negocio_id = $2",
        [target, negocioId],
      ],
    ];
    try {
      for (const [q, params] of demote(olga, pepe)) await s1.query(q, params);

      // s2 runs concurrently; with the fix its check waits for s1's commit.
      const s2Done = (async () => {
        for (const [q, params] of demote(pepe, olga)) await s2.query(q, params);
        await s2.query("commit");
      })();
      const s2Outcome = s2Done.then(
        () => "committed" as const,
        async (e: { code?: string }) => {
          await s2.query("rollback").catch(() => {});
          return e.code;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      await s1.query("commit");

      expect(await s2Outcome).toBe("23514");
    } finally {
      s1.release();
      s2.release();
      await pool.end();
    }

    const owners = await adminDb
      .select()
      .from(schema.membresia)
      .where(and(eq(schema.membresia.negocioId, negocioId), eq(schema.membresia.rol, "owner")));
    expect(owners.map((o) => o.usuarioId)).toEqual([olga]);
  });

  it("a usuario who is the only owner of a negocio cannot be deleted", async () => {
    const nico = await nuevoUsuario("Nico");
    const negocioId = await crearNegocio(appDb, nico, { nombre: "Nico", rubro: "spa" });

    await expect(
      adminDb.delete(schema.usuario).where(eq(schema.usuario.id, nico)),
    ).rejects.toThrow();

    expect(await membresiaDe(nico, negocioId)).toMatchObject({ rol: "owner" });
  });

  it("an owner can remove staff, and deleting the negocio removes every membership", async () => {
    const lara = await nuevoUsuario("Lara");
    const mati = await nuevoUsuario("Mati");
    const negocioId = await crearNegocio(appDb, lara, { nombre: "Con staff", rubro: "spa" });
    await withTenant(appDb, { usuarioId: lara, negocioId }, (tx) =>
      tx.insert(schema.membresia).values({ usuarioId: mati, negocioId, rol: "staff" }),
    );

    await withTenant(appDb, { usuarioId: lara, negocioId }, (tx) =>
      tx.execute(
        sql`delete from membresia where usuario_id = ${mati} and negocio_id = ${negocioId}`,
      ),
    );
    expect(await membresiaDe(mati, negocioId)).toBeUndefined();

    await withTenant(appDb, { usuarioId: lara, negocioId }, (tx) =>
      tx.delete(schema.negocio).where(eq(schema.negocio.id, negocioId)),
    );
    expect(await membresiaDe(lara, negocioId)).toBeUndefined();
    expect(await listarNegocios(appDb, lara)).toEqual([]);
  });
});
