import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { asistenteConfig, crearProveedorFalso } from "@turnia/ai";
import { configVacia } from "@turnia/core";
import { aplicarConfig, getDatabaseUrl, leerConfig, schema } from "@turnia/db";
import { tolerateForcedTermination } from "@turnia/db/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aplicarPropuesta, type DepsAplicar } from "./aplicar";

/** Camino completo con base real: proveedor falso → propuesta → aplicar (dueño, staff, versión vieja). */
const migrationsFolder = path.join(process.cwd(), "../../packages/db/drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const appRole = `turnia_test_login_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const appPassword = randomBytes(24).toString("hex");

function conUrl(base: string, cambios: { db?: string; user?: string; password?: string }) {
  const u = new URL(base);
  if (cambios.db) u.pathname = `/${cambios.db}`;
  if (cambios.user) u.username = cambios.user;
  if (cambios.password) u.password = cambios.password;
  return u.toString();
}

let adminPool: Pool;
let dbPool: Pool;
let appPool: Pool;
let db: ReturnType<typeof drizzle<typeof schema>>;
let deps: DepsAplicar;
let owner: string;
let staff: string;
let negocio: string;

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
  const url = conUrl(adminUrl, { db: testDbName });
  dbPool = tolerateForcedTermination(new Pool({ connectionString: url }));
  await migrate(drizzle(dbPool, { schema }), { migrationsFolder });
  await dbPool.query(`create role "${appRole}" login password '${appPassword}' nosuperuser`);
  await dbPool.query(`grant turnia_app to "${appRole}"`);

  const u = await dbPool.query(
    `insert into usuario (email, nombre) values ('owner@t.com','Owner'),('staff@t.com','Staff') returning id, email`,
  );
  owner = u.rows.find((r) => r.email === "owner@t.com").id;
  staff = u.rows.find((r) => r.email === "staff@t.com").id;
  negocio = (
    await dbPool.query(`insert into negocio (nombre, rubro) values ('N','barbería') returning id`)
  ).rows[0].id;
  await dbPool.query(
    `insert into membresia (usuario_id, negocio_id, rol) values ($1,$3,'owner'),($2,$3,'staff')`,
    [owner, staff, negocio],
  );

  appPool = tolerateForcedTermination(
    new Pool({ connectionString: conUrl(url, { user: appRole, password: appPassword }) }),
  );
  db = drizzle(appPool, { schema });
  deps = { aplicarConfig: (ctx, input) => aplicarConfig(db, ctx, input) };
}, 30_000);

afterAll(async () => {
  await appPool?.end();
  await dbPool?.query(`revoke turnia_app from "${appRole}"`);
  await dbPool?.query(`drop role "${appRole}"`);
  await dbPool?.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

const alisado = {
  clave: "alisado",
  nombre: "Alisado",
  duracionMin: 120,
  precio: 35000,
  margenMin: 0,
  sena: { tipo: "heredar" as const },
  activo: true,
};

async function proponer() {
  const ctx = { usuarioId: owner, negocioId: negocio };
  const { config, version } = await leerConfig(db, ctx);
  const llm = crearProveedorFalso([
    {
      llamadas: [
        {
          nombre: "proponerCambios",
          args: { propuesta: { ...config, servicios: [alisado] }, resumen: "Agrega alisado" },
        },
      ],
    },
  ]);
  const r = await asistenteConfig({
    llm,
    mensajes: [{ rol: "usuario", texto: "agregá alisado, 2 h, $35.000" }],
    configActual: config,
  });
  expect(r.propuesta).toBeDefined();
  return { propuesta: r.propuesta, version };
}

describe("aplicar con base real", () => {
  it("el staff no cambia nada", async () => {
    const { propuesta, version } = await proponer();
    const r = await aplicarPropuesta(
      deps,
      { usuarioId: staff, negocioId: negocio, rol: "staff" },
      { propuesta, version },
    );
    expect(r.ok).toBe(false);
    expect(
      (await leerConfig(db, { usuarioId: owner, negocioId: negocio })).config.servicios,
    ).toEqual([]);
  });

  it("aunque el cliente diga ser owner, la base exige serlo (staff con rol falso)", async () => {
    const { propuesta, version } = await proponer();
    const r = await aplicarPropuesta(
      deps,
      { usuarioId: staff, negocioId: negocio, rol: "owner" },
      { propuesta, version },
    );
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.mensaje).toMatch(/solo el dueño/i);
  });

  it("una propuesta manipulada por el cliente se rechaza sin escribir", async () => {
    const { propuesta, version } = await proponer();
    const mala = { ...(propuesta as object), servicios: [{ ...alisado, precio: -5 }] };
    const r = await aplicarPropuesta(
      deps,
      { usuarioId: owner, negocioId: negocio, rol: "owner" },
      { propuesta: mala, version },
    );
    expect(r.ok).toBe(false);
    expect(
      (await leerConfig(db, { usuarioId: owner, negocioId: negocio })).config.servicios,
    ).toEqual([]);
  });

  it("el dueño aplica; repetir con la versión vieja da version_desactualizada", async () => {
    const { propuesta, version } = await proponer();
    const sesion = { usuarioId: owner, negocioId: negocio, rol: "owner" };
    const r = await aplicarPropuesta(deps, sesion, { propuesta, version });
    expect(r).toMatchObject({ ok: true, desactivados: [] });
    expect(
      (await leerConfig(db, { usuarioId: owner, negocioId: negocio })).config.servicios.map(
        (s) => s.clave,
      ),
    ).toEqual(["alisado"]);

    const otra = await aplicarPropuesta(deps, sesion, {
      propuesta: { ...configVacia(), servicios: [] },
      version,
    });
    expect(otra).toMatchObject({ ok: false });
    if (!otra.ok) expect(otra.mensaje).toMatch(/cambió mientras charlabas/);
  });
});
