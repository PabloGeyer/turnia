import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import {
  conectarCuenta,
  desconectarCuenta,
  estadoConexionMp,
  leerCuenta,
  listarUltimosPagos,
} from "./mp-cuenta.js";
import * as schema from "./schema.js";
import { withTenant } from "./tenant.js";
import { tolerateForcedTermination } from "./test-utils.js";

// mp_cuenta vive en @turnia/db: los tokens (cifrados) solo los ven el owner del negocio y el
// worker; al staff solo le llega "conectado / no conectado" por una función SECURITY DEFINER.

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const sufijo = randomUUID().replace(/-/g, "").slice(0, 16);
const appRoleName = `turnia_mpc_app_${sufijo}`;
const workerRoleName = `turnia_mpc_worker_${sufijo}`;
const rolePassword = randomBytes(24).toString("hex");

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

type Db = ReturnType<typeof drizzle<typeof schema>>;
let adminPool: Pool;
let adminDbPool: Pool;
let appPool: Pool;
let workerPool: Pool;
let appDb: Db;
let workerDb: Db;

const q = async (text: string, params: unknown[] = []) =>
  (await adminDbPool.query(text, params)).rows as Record<string, unknown>[];

async function sqlstate(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code;
  }
  return undefined;
}

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
}
async function crearTenant(): Promise<Tenant> {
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
}
const asOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const asStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });

const TOKEN_A = "v1:TOKEN-ACCESO-CIFRADO-SECRETO";
const TOKEN_R = "v1:TOKEN-REFRESCO-CIFRADO-SECRETO";
const cuenta = (mpUserId = "123456789") => ({
  mpUserId,
  accessTokenCifrado: TOKEN_A,
  refreshTokenCifrado: TOKEN_R,
  expiraAt: new Date("2031-01-01T00:00:00Z"),
  scope: "offline_access read write",
});

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
  const dbUrl = conBase(adminUrl, testDbName);
  adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  await migrate(drizzle(adminDbPool, { schema }), { migrationsFolder });
  for (const [rol, grupo] of [
    [appRoleName, "turnia_app"],
    [workerRoleName, "turnia_worker"],
  ] as const) {
    await adminDbPool.query(`create role "${rol}" login password '${rolePassword}' nosuperuser`);
    await adminDbPool.query(`grant ${grupo} to "${rol}"`);
  }
  appPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, appRoleName, rolePassword), max: 6 }),
  );
  workerPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, workerRoleName, rolePassword), max: 3 }),
  );
  appDb = drizzle(appPool, { schema });
  workerDb = drizzle(workerPool, { schema });
}, 30_000);

afterAll(async () => {
  await appPool.end();
  await workerPool.end();
  await adminDbPool.query(`revoke turnia_app from "${appRoleName}"`);
  await adminDbPool.query(`revoke turnia_worker from "${workerRoleName}"`);
  await adminDbPool.query(`drop role "${appRoleName}"`);
  await adminDbPool.query(`drop role "${workerRoleName}"`);
  await adminDbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

describe("conectarCuenta / leerCuenta / desconectarCuenta (S2, S3)", () => {
  it("el owner conecta, relee (sin tokens) y reemplaza la cuenta de su negocio", async () => {
    const t = await crearTenant();
    expect(await leerCuenta(appDb, asOwner(t))).toBeNull();

    await conectarCuenta(appDb, asOwner(t), cuenta("111"));
    const leida = await leerCuenta(appDb, asOwner(t));
    expect(leida).toMatchObject({ mpUserId: "111" });
    expect(Object.keys(leida ?? {}).sort()).toEqual(["conectadoAt", "expiraAt", "mpUserId"]);
    expect(JSON.stringify(leida)).not.toContain("TOKEN");

    // Reconectar reemplaza (una cuenta por negocio) y refresca conectado_at.
    await conectarCuenta(appDb, asOwner(t), cuenta("222"));
    expect(await leerCuenta(appDb, asOwner(t))).toMatchObject({ mpUserId: "222" });
    expect(
      (await q("select count(*)::int as n from mp_cuenta where negocio_id = $1", [t.negocioId]))[0],
    ).toEqual({ n: 1 });
    expect(
      (
        await q("select access_token_cifrado from mp_cuenta where negocio_id = $1", [t.negocioId])
      )[0],
    ).toEqual({
      access_token_cifrado: TOKEN_A,
    });
  });

  it("el staff no puede conectar ni leer; otro negocio no ve ni toca nada", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    expect(await sqlstate(conectarCuenta(appDb, asStaff(t), cuenta()))).toBe("42501");
    await conectarCuenta(appDb, asOwner(t), cuenta("111"));
    expect(await leerCuenta(appDb, asStaff(t))).toBeNull();
    expect(await leerCuenta(appDb, asOwner(otro))).toBeNull();
    // El owner de otro negocio no puede escribir con el negocioId ajeno.
    expect(
      await sqlstate(
        conectarCuenta(appDb, { usuarioId: otro.owner, negocioId: t.negocioId }, cuenta("999")),
      ),
    ).toBe("42501");
    expect(await desconectarCuenta(appDb, asStaff(t))).toBe(false);
    expect(await desconectarCuenta(appDb, asOwner(otro))).toBe(false);
    expect(await leerCuenta(appDb, asOwner(t))).toMatchObject({ mpUserId: "111" });
  });

  it("desconectar borra la fila: true si había algo, false si no", async () => {
    const t = await crearTenant();
    await conectarCuenta(appDb, asOwner(t), cuenta());
    expect(await desconectarCuenta(appDb, asOwner(t))).toBe(true);
    expect(await desconectarCuenta(appDb, asOwner(t))).toBe(false);
    expect(await leerCuenta(appDb, asOwner(t))).toBeNull();
  });
});

describe("estadoConexionMp: lo único que ve el staff de la conexión (S2, S3)", () => {
  it("el staff y el owner ven conectado + fecha, sin ninguna otra columna", async () => {
    const t = await crearTenant();
    expect(await estadoConexionMp(appDb, asStaff(t))).toEqual({
      conectado: false,
      conectadoAt: null,
    });

    await conectarCuenta(appDb, asOwner(t), cuenta());
    const [fila] = await q("select conectado_at from mp_cuenta where negocio_id = $1", [
      t.negocioId,
    ]);
    for (const ctx of [asStaff(t), asOwner(t)]) {
      expect(await estadoConexionMp(appDb, ctx)).toEqual({
        conectado: true,
        conectadoAt: fila?.conectado_at,
      });
    }

    await desconectarCuenta(appDb, asOwner(t));
    expect(await estadoConexionMp(appDb, asStaff(t))).toEqual({
      conectado: false,
      conectadoAt: null,
    });
  });

  it("la función solo devuelve conectado y conectado_at: nunca tokens, ni siquiera cifrados", async () => {
    const t = await crearTenant();
    await conectarCuenta(appDb, asOwner(t), cuenta("777"));
    const r = await withTenant(appDb, asStaff(t), (tx) =>
      tx.execute(sql`select * from mp_conexion_estado()`),
    );
    expect(r.fields.map((f) => f.name)).toEqual(["conectado", "conectado_at"]);
    expect(r.rows).toHaveLength(1);
    const texto = JSON.stringify(r.rows);
    for (const secreto of ["TOKEN", "777", "scope", "offline_access"]) {
      expect(texto).not.toContain(secreto);
    }
  });

  it("respeta el tenant: quien no es miembro del negocio activo, o no hay contexto, ve 'no conectado'", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    await conectarCuenta(appDb, asOwner(t), cuenta());
    // El otro owner con el negocio ajeno como activo: no es miembro.
    expect(
      await estadoConexionMp(appDb, { usuarioId: otro.owner, negocioId: t.negocioId }),
    ).toEqual({ conectado: false, conectadoAt: null });
    // Su propio negocio no tiene cuenta.
    expect(await estadoConexionMp(appDb, asOwner(otro))).toEqual({
      conectado: false,
      conectadoAt: null,
    });
    // Sin contexto de tenant.
    const sinContexto = await appDb.execute(sql`select * from mp_conexion_estado()`);
    expect(sinContexto.rows).toEqual([{ conectado: false, conectado_at: null }]);
    // Un usuario que ni existe como miembro.
    expect(
      await estadoConexionMp(appDb, { usuarioId: randomUUID(), negocioId: t.negocioId }),
    ).toEqual({ conectado: false, conectadoAt: null });
  });

  it("endurecimiento de la función: SECURITY DEFINER, search_path fijado con pg_temp al final, EXECUTE solo turnia_app", async () => {
    const [f] = await q(
      `select prosecdef, proconfig, pg_get_functiondef(p.oid) as def,
              has_function_privilege('turnia_app', p.oid, 'EXECUTE') as app,
              has_function_privilege('turnia_worker', p.oid, 'EXECUTE') as worker,
              has_function_privilege('public', p.oid, 'EXECUTE') as publico
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'mp_conexion_estado'`,
    );
    expect(f).toMatchObject({ prosecdef: true, app: true, worker: false, publico: false });
    const config = (f?.proconfig ?? []) as string[];
    expect(config).toContain("search_path=pg_catalog, public, pg_temp");
    expect(config).toContain("row_security=off");
    // Todo lo que toca está calificado con public.
    const def = String(f?.def);
    expect(def).toMatch(/public\.mp_cuenta/);
    expect(def).not.toMatch(/\bfrom\s+mp_cuenta\b/i);
    expect(def).not.toMatch(/\bjoin\s+mp_cuenta\b/i);
    // El worker no puede ejecutarla (42501).
    expect(await sqlstate(workerDb.execute(sql`select * from mp_conexion_estado()`))).toBe("42501");
  });
});

describe("listarUltimosPagos", () => {
  it("devuelve los pagos del negocio activo con link y error, visibles para el staff; otro negocio no ve nada", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    const profesional = randomUUID();
    const servicio = randomUUID();
    await q("insert into profesional (id, negocio_id, nombre) values ($1, $2, 'P')", [
      profesional,
      t.negocioId,
    ]);
    await q(
      "insert into servicio (id, negocio_id, nombre, duracion_min, precio) values ($1, $2, 'S', 30, 1000)",
      [servicio, t.negocioId],
    );
    await q(
      "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
      [t.negocioId, profesional, servicio],
    );
    for (let i = 0; i < 22; i++) {
      const inicio = new Date(Date.now() + (i + 1) * 3_600_000);
      const [turno] = await q(
        `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, vence_at, precio, sena_monto)
         values ($1,$2,$3,'C','+5491100000000',$4,$5,$5,'pendiente_sena',now() + interval '20 minutes',1000,300) returning id`,
        [t.negocioId, profesional, servicio, inicio, new Date(inicio.getTime() + 1_800_000)],
      );
      const [pago] = await q(
        "insert into pago (negocio_id, turno_id, monto) values ($1, $2, 300) returning id",
        [t.negocioId, turno?.id],
      );
      // El error del link lo escribe el worker con un UPDATE (un INSERT no puede traerlo).
      if (i === 21)
        await q("update pago set link_error = 'mp_no_conectado' where id = $1", [pago?.id]);
    }
    const lista = await listarUltimosPagos(appDb, asStaff(t));
    expect(lista).toHaveLength(20);
    expect(lista[0]).toMatchObject({ estado: "pendiente", monto: 300, linkPago: null });
    expect(lista.some((p) => p.linkError === "mp_no_conectado")).toBe(true);
    expect(await listarUltimosPagos(appDb, asOwner(otro))).toHaveLength(0);
  });
});
