import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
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
let appPool: Pool;
let appDb: Db;

/** SQLSTATE of a rejected promise (drizzle wraps the pg error in `cause`). */
async function sqlstate(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code;
  }
}

/** Constraint name of a rejected promise (23514 raised by the guards). */
async function constraintOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    const e = error as { constraint?: string; cause?: { constraint?: string } };
    return e.cause?.constraint ?? e.constraint;
  }
}

async function q(text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const result = await adminDbPool.query(text, params);
  return result.rows;
}

// Buenos Aires is UTC-3 all year (no DST). 2030-01-07 is a Monday.
const LUNES = "2030-01-07";
/** UTC instant of a local Buenos Aires wall-clock time. */
function local(fecha: string, hora: string): Date {
  return new Date(`${fecha}T${hora}:00-03:00`);
}
/** `ahora` used by the tests: a Sunday, well before LUNES. */
const AHORA = local("2030-01-06", "12:00");

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
  /** Sorted so that profesionalA.id < profesionalB.id (tie-break of elegirProfesional). */
  profesionalA: string;
  profesionalB: string;
  /** Corte: 30 min, $7000, sin margen, seña global fija $3000. */
  corte: string;
  /** Color: 60 min, $20000, margen 10, seña propia 50 %. */
  color: string;
}

const asOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const asStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });

async function crearTenant(): Promise<Tenant> {
  const owner = randomUUID();
  const staff = randomUUID();
  const negocioId = randomUUID();
  const [profesionalA, profesionalB] = [randomUUID(), randomUUID()].sort() as [string, string];
  const corte = randomUUID();
  const color = randomUUID();
  await q("insert into usuario (id, email) values ($1, $2), ($3, $4)", [
    owner,
    `owner-${owner}@turnia.test`,
    staff,
    `staff-${staff}@turnia.test`,
  ]);
  await q("insert into negocio (id, nombre, rubro) values ($1, 'Negocio', 'peluquería')", [
    negocioId,
  ]);
  await q(
    "insert into membresia (usuario_id, negocio_id, rol) values ($1, $3, 'owner'), ($2, $3, 'staff')",
    [owner, staff, negocioId],
  );
  await q(
    `insert into config_turnos (negocio_id, sena_tipo, sena_valor, sena_reembolsable_hasta_horas)
     values ($1, 'fija', 3000, 24)`,
    [negocioId],
  );
  await q(
    "insert into profesional (id, negocio_id, nombre) values ($1, $3, 'Ana'), ($2, $3, 'Beto')",
    [profesionalA, profesionalB, negocioId],
  );
  await q(
    `insert into servicio (id, negocio_id, nombre, duracion_min, precio, margen_min, sena_tipo, sena_valor)
     values ($1, $3, 'Corte', 30, 7000, 0, 'heredar', null),
            ($2, $3, 'Color', 60, 20000, 10, 'porcentaje', 50)`,
    [corte, color, negocioId],
  );
  for (const p of [profesionalA, profesionalB]) {
    for (const s of [corte, color]) {
      await q(
        "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
        [negocioId, p, s],
      );
    }
  }
  // Lunes a viernes 10:00-20:00 (horario del negocio).
  for (const dia of [1, 2, 3, 4, 5]) {
    await q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '10:00', '20:00')",
      [negocioId, dia],
    );
  }
  return { negocioId, owner, staff, profesionalA, profesionalB, corte, color };
}

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);

  const dbUrl = withDatabase(adminUrl, testDbName);
  adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  await migrate(drizzle(adminDbPool, { schema }), { migrationsFolder });

  await adminDbPool.query(
    `create role "${appRoleName}" login password '${appRolePassword}' nosuperuser`,
  );
  await adminDbPool.query(`grant turnia_app to "${appRoleName}"`);

  appPool = tolerateForcedTermination(
    new Pool({
      connectionString: withCredentials(dbUrl, appRoleName, appRolePassword),
      max: 12,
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

// ---------------------------------------------------------------------------
// Guards de la base (0010): turnia_app no puede saltearse las reglas de reserva
// ---------------------------------------------------------------------------

describe("guards de la base: INSERT directo de turnos como turnia_app", () => {
  /** Direct insert through the app role; every column overridable. */
  function insertarDirecto(
    t: Tenant,
    o: {
      profesionalId?: string;
      servicioId?: string;
      inicio?: Date;
      finMin?: number;
      ocupadoMin?: number;
      precio?: number;
      sena?: number;
    } = {},
  ) {
    const inicio = o.inicio ?? local(LUNES, "10:00");
    const fin = new Date(inicio.getTime() + (o.finMin ?? 30) * 60_000);
    const ocupado = new Date(inicio.getTime() + (o.ocupadoMin ?? o.finMin ?? 30) * 60_000);
    return withTenant(appDb, asStaff(t), (tx) =>
      tx.execute(
        sql`insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, precio, sena_monto)
            values (${t.negocioId}, ${o.profesionalId ?? t.profesionalA}, ${o.servicioId ?? t.corte}, 'Cliente', '+5491100000000',
                    ${inicio.toISOString()}, ${fin.toISOString()}, ${ocupado.toISOString()}, ${o.precio ?? 7000}, ${o.sena ?? 3000})`,
      ),
    );
  }

  it("un turno consistente con el servicio se inserta", async () => {
    const t = await crearTenant();
    await insertarDirecto(t);
    // Color: 60 min + 10 de margen.
    await insertarDirecto(t, {
      servicioId: t.color,
      inicio: local(LUNES, "12:00"),
      finMin: 60,
      ocupadoMin: 70,
    });
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(2);
  });

  it("fin distinto de inicio + duración del servicio → 23514 (turno_duracion_servicio)", async () => {
    const t = await crearTenant();
    for (const finMin of [15, 45, 60]) {
      const p = insertarDirecto(t, { finMin });
      expect(await constraintOf(p), `fin +${finMin}`).toBe("turno_duracion_servicio");
    }
    expect(await sqlstate(insertarDirecto(t, { finMin: 45 }))).toBe("23514");
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(0);
  });

  it("ocupado_hasta distinto de fin + margen del servicio → 23514 (turno_margen_servicio)", async () => {
    const t = await crearTenant();
    // Corte no tiene margen: ocupar de más (o de menos) es una trampa.
    expect(await constraintOf(insertarDirecto(t, { finMin: 30, ocupadoMin: 45 }))).toBe(
      "turno_margen_servicio",
    );
    // Color tiene margen 10: sin margen, el slot siguiente quedaría libre de más.
    expect(
      await constraintOf(insertarDirecto(t, { servicioId: t.color, finMin: 60, ocupadoMin: 60 })),
    ).toBe("turno_margen_servicio");
    expect(await sqlstate(insertarDirecto(t, { finMin: 30, ocupadoMin: 45 }))).toBe("23514");
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(0);
  });

  it("profesional que no realiza el servicio → 23514 (turno_profesional_servicio)", async () => {
    const t = await crearTenant();
    const sinServicio = randomUUID();
    await q("insert into profesional (id, negocio_id, nombre) values ($1, $2, 'Carla')", [
      sinServicio,
      t.negocioId,
    ]);
    // Carla hace Color pero no Corte.
    await q(
      "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
      [t.negocioId, sinServicio, t.color],
    );
    expect(await constraintOf(insertarDirecto(t, { profesionalId: sinServicio }))).toBe(
      "turno_profesional_servicio",
    );
    expect(await sqlstate(insertarDirecto(t, { profesionalId: sinServicio }))).toBe("23514");
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(0);
  });

  it("servicio o profesional inactivo → 23514, pero un turno existente se puede cancelar", async () => {
    const t = await crearTenant();
    await insertarDirecto(t);
    await q("update servicio set activo = false where id = $1", [t.corte]);
    expect(await constraintOf(insertarDirecto(t, { inicio: local(LUNES, "11:00") }))).toBe(
      "turno_servicio_activo",
    );
    await q("update servicio set activo = true where id = $1", [t.corte]);
    await q("update profesional set activo = false where id = $1", [t.profesionalA]);
    expect(await constraintOf(insertarDirecto(t, { inicio: local(LUNES, "11:00") }))).toBe(
      "turno_profesional_activo",
    );
    // Cancelling the existing turno still works for an inactive professional.
    const r = await withTenant(appDb, asStaff(t), (tx) =>
      tx.execute(
        sql`update turno set estado = 'cancelado', cancelado_at = now() where negocio_id = ${t.negocioId}`,
      ),
    );
    expect(r.rowCount).toBe(1);
  });

  it("la seña no puede superar el precio (CHECK turno_sena_le_precio_check)", async () => {
    const t = await crearTenant();
    const p = insertarDirecto(t, { precio: 1000, sena: 1001 });
    expect(await constraintOf(p)).toBe("turno_sena_le_precio_check");
    await insertarDirecto(t, { precio: 1000, sena: 1000 });
  });
});

describe("guards de la base: UPDATE de turnos como turnia_app (staff)", () => {
  async function turnoExistente(t: Tenant): Promise<string> {
    const rows = await q(
      `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono,
                          inicio, fin, ocupado_hasta, precio, sena_monto)
       values ($1, $2, $3, 'Cliente', '+5491100000000', $4, $5, $5, 7000, 3000) returning id`,
      [
        t.negocioId,
        t.profesionalA,
        t.corte,
        local(LUNES, "10:00").toISOString(),
        local(LUNES, "10:30").toISOString(),
      ],
    );
    return String(rows[0]?.id);
  }

  it("el staff no puede cambiar precio ni sena_monto (snapshots) → 23514 (turno_inmutable)", async () => {
    const t = await crearTenant();
    const id = await turnoExistente(t);
    for (const set of ["precio = 1", "sena_monto = 0", "precio = 9000, sena_monto = 9000"]) {
      const p = withTenant(appDb, asStaff(t), (tx) =>
        tx.execute(sql.raw(`update turno set ${set} where id = '${id}'`)),
      );
      expect(await constraintOf(p), set).toBe("turno_inmutable");
    }
    const fila = (await q("select precio, sena_monto from turno where id = $1", [id]))[0];
    expect(fila).toEqual({ precio: 7000, sena_monto: 3000 });
  });

  it("tampoco se pueden mover servicio, profesional, horario, cliente ni negocio", async () => {
    const t = await crearTenant();
    const id = await turnoExistente(t);
    const otro = await crearTenant();
    const cambios: [string, unknown[]][] = [
      ["servicio_id = $2", [t.color]],
      ["profesional_id = $2", [t.profesionalB]],
      ["inicio = inicio + interval '15 minutes'", []],
      ["fin = fin + interval '15 minutes'", []],
      ["ocupado_hasta = ocupado_hasta + interval '15 minutes'", []],
      ["cliente_nombre = 'Otro'", []],
      ["cliente_telefono = '123'", []],
      ["negocio_id = $2", [otro.negocioId]],
    ];
    for (const [set, extra] of cambios) {
      const c = await adminDbPool.connect();
      try {
        // As turnia_app (RLS active), through a plain query for exact parameters.
        await c.query("begin");
        await c.query(`set local role "${appRoleName}"`);
        await c.query("select set_config('app.usuario_id', $1, true)", [t.staff]);
        await c.query("select set_config('app.negocio_id', $1, true)", [t.negocioId]);
        const estado = await sqlstate(
          c.query(`update turno set ${set} where id = $1`, [id, ...extra]),
        );
        expect(estado, set).toBe("23514");
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
    const fila = (await q("select profesional_id, servicio_id from turno where id = $1", [id]))[0];
    expect(fila).toEqual({ profesional_id: t.profesionalA, servicio_id: t.corte });
  });

  it("el staff sí puede cancelar: cambiar estado y cancelado_at", async () => {
    const t = await crearTenant();
    const id = await turnoExistente(t);
    const r = await withTenant(appDb, asStaff(t), (tx) =>
      tx.execute(sql`update turno set estado = 'cancelado', cancelado_at = now() where id = ${id}`),
    );
    expect(r.rowCount).toBe(1);
    expect((await q("select estado from turno where id = $1", [id]))[0]?.estado).toBe("cancelado");
  });
});
