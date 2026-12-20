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
  cancelarTurno,
  consultarDisponibilidad,
  HorarioOcupadoError,
  ReservaError,
  reprogramarTurno,
  reservarTurno,
  traducirErrorReserva,
} from "./reservas.js";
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

// ---------------------------------------------------------------------------
// Operaciones de reserva (T5)
// ---------------------------------------------------------------------------

const CLIENTE = { nombre: "María Pérez", telefono: "+54 9 11 5555-0000" };

/** Rejected value of a promise (fails the test when it resolves). */
async function rechazo(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("se esperaba un rechazo y la promesa se resolvió");
}

async function codigoDe(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await rechazo(promise);
  expect(error).toBeInstanceOf(ReservaError);
  return (error as ReservaError).codigo;
}

async function turnosDe(t: Tenant): Promise<Record<string, unknown>[]> {
  return q("select * from turno where negocio_id = $1 order by inicio, created_at", [t.negocioId]);
}

function reservar(
  t: Tenant,
  o: {
    servicioId?: string;
    profesionalId?: string;
    inicio?: Date;
    ahora?: Date;
    cliente?: { nombre: string; telefono: string };
  } = {},
) {
  return reservarTurno(appDb, asStaff(t), {
    servicioId: o.servicioId ?? t.corte,
    profesionalId: o.profesionalId ?? t.profesionalA,
    inicio: o.inicio ?? local(LUNES, "10:00"),
    cliente: o.cliente ?? CLIENTE,
    ahora: o.ahora ?? AHORA,
  });
}

const iso = (d: unknown): string => (d as Date).toISOString();

describe("consultarDisponibilidad (S1, S2, S9, S13)", () => {
  it("devuelve los horarios libres del profesional cada 15 minutos, en hora local del negocio", async () => {
    const t = await crearTenant();
    const slots = await consultarDisponibilidad(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      desde: LUNES,
      hasta: LUNES,
      ahora: AHORA,
    });
    // 10:00 … 19:30 cada 15 min (el corte de 30 min tiene que entrar en la franja).
    expect(slots).toHaveLength(39);
    expect(iso(slots[0]?.inicio)).toBe(local(LUNES, "10:00").toISOString());
    expect(iso(slots[0]?.fin)).toBe(local(LUNES, "10:30").toISOString());
    expect(iso(slots.at(-1)?.inicio)).toBe(local(LUNES, "19:30").toISOString());
    expect(slots[0]?.profesionalIds).toEqual([t.profesionalA]);
  });

  it('con "cualquiera" ofrece el horario si algún profesional está libre', async () => {
    const t = await crearTenant();
    await reservar(t, { profesionalId: t.profesionalA });
    const slots = await consultarDisponibilidad(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: "cualquiera",
      desde: LUNES,
      hasta: LUNES,
      ahora: AHORA,
    });
    const diez = slots.find((s) => s.inicio.getTime() === local(LUNES, "10:00").getTime());
    expect(diez?.profesionalIds).toEqual([t.profesionalB]);
    const diezYMedia = slots.find((s) => s.inicio.getTime() === local(LUNES, "10:30").getTime());
    expect(diezYMedia?.profesionalIds).toEqual([t.profesionalA, t.profesionalB]);
  });

  it("no ofrece los horarios ocupados por turnos ni los bloqueados (y el margen cuenta)", async () => {
    const t = await crearTenant();
    // Color 10:00-11:00 + 10 min de margen: el profesional A queda ocupado hasta 11:10.
    await reservar(t, { servicioId: t.color, profesionalId: t.profesionalA });
    await q(
      "insert into bloqueo (negocio_id, profesional_id, inicio, fin, motivo) values ($1, $2, $3, $4, 'Trámite')",
      [
        t.negocioId,
        t.profesionalA,
        local(LUNES, "15:00").toISOString(),
        local(LUNES, "16:00").toISOString(),
      ],
    );
    const slots = await consultarDisponibilidad(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      desde: LUNES,
      hasta: LUNES,
      ahora: AHORA,
    });
    const horas = slots.map((s) => s.inicio.getTime());
    expect(horas).not.toContain(local(LUNES, "10:45").getTime());
    expect(horas).not.toContain(local(LUNES, "11:00").getTime());
    expect(horas).toContain(local(LUNES, "11:15").getTime());
    expect(horas).not.toContain(local(LUNES, "14:45").getTime()); // el corte invadiría el bloqueo
    expect(horas).not.toContain(local(LUNES, "15:30").getTime());
    expect(horas).toContain(local(LUNES, "16:00").getTime());
  });

  it("zona horaria desconocida → error claro, sin tocar nada", async () => {
    const t = await crearTenant();
    await q("update config_turnos set zona_horaria = 'Marte/Olimpo' where negocio_id = $1", [
      t.negocioId,
    ]);
    const error = await rechazo(
      consultarDisponibilidad(appDb, asStaff(t), {
        servicioId: t.corte,
        profesionalId: "cualquiera",
        desde: LUNES,
        hasta: LUNES,
        ahora: AHORA,
      }),
    );
    expect(error).toBeInstanceOf(ReservaError);
    expect((error as ReservaError).codigo).toBe("zona_horaria_invalida");
    expect((error as Error).message).toContain("Marte/Olimpo");
    expect(await codigoDe(reservar(t))).toBe("zona_horaria_invalida");
    expect(await turnosDe(t)).toHaveLength(0);
  });

  it("servicio o profesional inexistentes, inactivos o que no lo realizan → error de dominio", async () => {
    const t = await crearTenant();
    const consulta = (servicioId: string, profesionalId: string) =>
      consultarDisponibilidad(appDb, asStaff(t), {
        servicioId,
        profesionalId,
        desde: LUNES,
        hasta: LUNES,
        ahora: AHORA,
      });
    expect(await codigoDe(consulta(randomUUID(), "cualquiera"))).toBe("servicio_no_disponible");
    expect(await codigoDe(consulta(t.corte, randomUUID()))).toBe("profesional_no_disponible");
    await q("update servicio set activo = false where id = $1", [t.corte]);
    expect(await codigoDe(consulta(t.corte, "cualquiera"))).toBe("servicio_no_disponible");
    await q("update profesional set activo = false where id = $1", [t.profesionalA]);
    expect(await codigoDe(consulta(t.color, t.profesionalA))).toBe("profesional_no_disponible");
    // "cualquiera" ignora al inactivo.
    const slots = await consulta(t.color, "cualquiera");
    expect(slots[0]?.profesionalIds).toEqual([t.profesionalB]);
  });
});

describe("feriados y puentes (S9, S13)", () => {
  const AHORA_FEB = local("2030-02-01", "12:00");
  const NACIONAL = "2030-02-04"; // lunes
  const PUENTE = "2030-02-11"; // lunes
  const PUENTE_CERRADO = "2030-02-18"; // lunes

  beforeAll(async () => {
    await adminDbPool.query(
      `insert into feriado (fecha, nombre, tipo) values
         ('${NACIONAL}', 'Feriado de prueba', 'nacional'),
         ('${PUENTE}', 'Puente de prueba', 'puente'),
         ('${PUENTE_CERRADO}', 'Puente cerrado de prueba', 'puente')
       on conflict (fecha) do update set tipo = excluded.tipo`,
    );
  });

  it("un feriado nacional cierra: no se ofrece ni se puede reservar (S9)", async () => {
    const t = await crearTenant();
    const slots = await consultarDisponibilidad(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: "cualquiera",
      desde: NACIONAL,
      hasta: NACIONAL,
      ahora: AHORA_FEB,
    });
    expect(slots).toHaveLength(0);
    expect(
      await codigoDe(reservar(t, { inicio: local(NACIONAL, "10:00"), ahora: AHORA_FEB })),
    ).toBe("horario_no_disponible");
    expect(await turnosDe(t)).toHaveLength(0);
  });

  it("con atiende_feriados el negocio abre los feriados nacionales (S9)", async () => {
    const t = await crearTenant();
    await q("update config_turnos set atiende_feriados = true where negocio_id = $1", [
      t.negocioId,
    ]);
    const turno = await reservar(t, { inicio: local(NACIONAL, "10:00"), ahora: AHORA_FEB });
    expect(iso(turno.inicio)).toBe(local(NACIONAL, "10:00").toISOString());
  });

  it("un puente NO cierra por defecto: se ofrece y se reserva (S13)", async () => {
    const t = await crearTenant();
    const slots = await consultarDisponibilidad(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: "cualquiera",
      desde: PUENTE,
      hasta: PUENTE,
      ahora: AHORA_FEB,
    });
    expect(slots).toHaveLength(39);
    const turno = await reservar(t, { inicio: local(PUENTE, "10:00"), ahora: AHORA_FEB });
    expect(turno.estado).toBe("reservado");
  });

  it("un puente cierra solo si el negocio lo bloquea explícitamente (S13)", async () => {
    const t = await crearTenant();
    await q(
      "insert into bloqueo (negocio_id, inicio, fin, motivo) values ($1, $2, $3, 'Puente cerrado')",
      [
        t.negocioId,
        local(PUENTE_CERRADO, "00:00").toISOString(),
        local("2030-02-19", "00:00").toISOString(),
      ],
    );
    const slots = await consultarDisponibilidad(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: "cualquiera",
      desde: PUENTE_CERRADO,
      hasta: PUENTE_CERRADO,
      ahora: AHORA_FEB,
    });
    expect(slots).toHaveLength(0);
    expect(
      await codigoDe(reservar(t, { inicio: local(PUENTE_CERRADO, "10:00"), ahora: AHORA_FEB })),
    ).toBe("horario_no_disponible");
    // Otro negocio sin ese bloqueo sigue abierto ese día.
    const otro = await crearTenant();
    await reservar(otro, { inicio: local(PUENTE_CERRADO, "10:00"), ahora: AHORA_FEB });
  });
});

describe("reservarTurno: reglas de la reserva (S1, S2, S10, S11)", () => {
  it("reserva un horario libre y guarda fin, ocupado_hasta, precio y seña (snapshot)", async () => {
    const t = await crearTenant();
    const turno = await reservar(t);
    expect(turno).toMatchObject({
      negocioId: t.negocioId,
      profesionalId: t.profesionalA,
      servicioId: t.corte,
      clienteNombre: "María Pérez",
      clienteTelefono: "+54 9 11 5555-0000",
      estado: "reservado",
      precio: 7000,
      senaMonto: 3000, // seña global fija
      canceladoAt: null,
    });
    expect(iso(turno.inicio)).toBe(local(LUNES, "10:00").toISOString());
    expect(iso(turno.fin)).toBe(local(LUNES, "10:30").toISOString());
    expect(iso(turno.ocupadoHasta)).toBe(local(LUNES, "10:30").toISOString());
    const [fila] = await turnosDe(t);
    expect(fila).toMatchObject({
      id: turno.id,
      precio: 7000,
      sena_monto: 3000,
      estado: "reservado",
    });
  });

  it("servicio con margen y seña propia: ocupado_hasta = fin + margen; seña del servicio (S10, S11)", async () => {
    const t = await crearTenant();
    const turno = await reservar(t, { servicioId: t.color, inicio: local(LUNES, "12:00") });
    expect(iso(turno.fin)).toBe(local(LUNES, "13:00").toISOString());
    expect(iso(turno.ocupadoHasta)).toBe(local(LUNES, "13:10").toISOString());
    expect(turno.precio).toBe(20000);
    expect(turno.senaMonto).toBe(10000); // 50 % de 20000
    // El margen bloquea al siguiente cliente del mismo profesional hasta 13:10.
    expect(await codigoDe(reservar(t, { inicio: local(LUNES, "13:00") }))).toBe("horario_ocupado");
    await reservar(t, { inicio: local(LUNES, "13:15") });
  });

  it("el snapshot no cambia si después cambia el precio del servicio", async () => {
    const t = await crearTenant();
    const turno = await reservar(t);
    await q("update servicio set precio = 9000 where id = $1", [t.corte]);
    const nuevo = await reservar(t, { inicio: local(LUNES, "11:00") });
    expect(nuevo.precio).toBe(9000);
    expect(nuevo.senaMonto).toBe(3000);
    expect((await turnosDe(t))[0]).toMatchObject({ id: turno.id, precio: 7000 });
  });

  it("rechaza un horario fuera de la disponibilidad: grilla, franja, día sin franja, pasado (S2)", async () => {
    const t = await crearTenant();
    const casos: [string, Date][] = [
      ["fuera de la grilla de 15 min", local(LUNES, "10:07")],
      ["antes de abrir", local(LUNES, "09:30")],
      ["no entra el servicio al cierre", local(LUNES, "19:45")],
      ["después de cerrar", local(LUNES, "21:00")],
      ["sábado sin franjas", local("2030-01-12", "11:00")],
      ["en el pasado", local("2030-01-01", "11:00")],
    ];
    for (const [nombre, inicio] of casos) {
      expect(await codigoDe(reservar(t, { inicio })), nombre).toBe("horario_no_disponible");
    }
    expect(await turnosDe(t)).toHaveLength(0);
  });

  it("respeta la anticipación mínima y máxima del negocio (S8)", async () => {
    const t = await crearTenant();
    const ahora = local(LUNES, "09:00");
    // Mínimo de 120 min con ahora = 09:00: 10:45 es demasiado pronto, 11:00 entra justo.
    await q("update config_turnos set anticipacion_min_minutos = 120 where negocio_id = $1", [
      t.negocioId,
    ]);
    expect(await codigoDe(reservar(t, { inicio: local(LUNES, "10:45"), ahora }))).toBe(
      "horario_no_disponible",
    );
    const justo = await reservar(t, { inicio: local(LUNES, "11:00"), ahora });
    expect(justo.estado).toBe("reservado");
    // Máximo 30 días.
    expect(await codigoDe(reservar(t, { inicio: local("2030-02-11", "10:00"), ahora }))).toBe(
      "horario_no_disponible",
    );
  });

  it("un horario ya ocupado por otro turno → HorarioOcupadoError; turnos contiguos sí (S1)", async () => {
    const t = await crearTenant();
    await reservar(t);
    const error = await rechazo(reservar(t));
    expect(error).toBeInstanceOf(HorarioOcupadoError);
    expect(error).toBeInstanceOf(ReservaError);
    expect((error as HorarioOcupadoError).codigo).toBe("horario_ocupado");
    expect(await codigoDe(reservar(t, { inicio: local(LUNES, "10:15") }))).toBe("horario_ocupado");
    await reservar(t, { inicio: local(LUNES, "10:30") }); // contiguo
    await reservar(t, { inicio: local(LUNES, "10:00"), profesionalId: t.profesionalB }); // otro profesional
    expect(await turnosDe(t)).toHaveLength(3);
  });

  it('"cualquiera" asigna con elegirProfesional: menos minutos reservados ese día, empate por id (S4)', async () => {
    const t = await crearTenant();
    const a = await reservar(t, { profesionalId: "cualquiera", inicio: local(LUNES, "10:00") });
    expect(a.profesionalId).toBe(t.profesionalA); // empate en 0 → id menor
    const b = await reservar(t, { profesionalId: "cualquiera", inicio: local(LUNES, "10:00") });
    expect(b.profesionalId).toBe(t.profesionalB); // A ya está ocupado a esa hora
    // Mismo horario con ambos ocupados: no hay a quién asignar.
    expect(
      await codigoDe(reservar(t, { profesionalId: "cualquiera", inicio: local(LUNES, "10:00") })),
    ).toBe("horario_ocupado");
    // A y B tienen 30 min: a las 11:00 vuelve a ganar A (empate, id menor)…
    const c = await reservar(t, { profesionalId: "cualquiera", inicio: local(LUNES, "11:00") });
    expect(c.profesionalId).toBe(t.profesionalA);
    // …y ahora A tiene 60 y B 30: a las 12:00 le toca a B.
    const d = await reservar(t, { profesionalId: "cualquiera", inicio: local(LUNES, "12:00") });
    expect(d.profesionalId).toBe(t.profesionalB);
  });

  it("profesional que no hace el servicio, inactivo o servicio inactivo → rechazado", async () => {
    const t = await crearTenant();
    const sinServicio = randomUUID();
    await q("insert into profesional (id, negocio_id, nombre) values ($1, $2, 'Carla')", [
      sinServicio,
      t.negocioId,
    ]);
    expect(await codigoDe(reservar(t, { profesionalId: sinServicio }))).toBe(
      "profesional_no_disponible",
    );
    await q("update profesional set activo = false where id = $1", [t.profesionalB]);
    expect(await codigoDe(reservar(t, { profesionalId: t.profesionalB }))).toBe(
      "profesional_no_disponible",
    );
    await q("update servicio set activo = false where id = $1", [t.corte]);
    expect(await codigoDe(reservar(t))).toBe("servicio_no_disponible");
    expect(await codigoDe(reservar(t, { profesionalId: "cualquiera" }))).toBe(
      "servicio_no_disponible",
    );
    expect(await turnosDe(t)).toHaveLength(0);
  });

  it("datos del cliente inválidos → cliente_invalido, sin guardar nada", async () => {
    const t = await crearTenant();
    const malos = [
      { nombre: "", telefono: "+5491155550000" },
      { nombre: "   ", telefono: "+5491155550000" },
      { nombre: "x".repeat(101), telefono: "+5491155550000" },
      { nombre: "Ana\u0000", telefono: "+5491155550000" },
      { nombre: "Ana", telefono: "" },
      { nombre: "Ana", telefono: "abc" },
      { nombre: "Ana", telefono: "123" },
      { nombre: "Ana", telefono: "+54 11 5555-0000; drop table turno" },
    ];
    for (const cliente of malos) {
      expect(await codigoDe(reservar(t, { cliente })), JSON.stringify(cliente)).toBe(
        "cliente_invalido",
      );
    }
    expect(await turnosDe(t)).toHaveLength(0);
    // Se recortan espacios.
    const ok = await reservar(t, { cliente: { nombre: "  Ana  ", telefono: " +5491155550000 " } });
    expect(ok.clienteNombre).toBe("Ana");
    expect(ok.clienteTelefono).toBe("+5491155550000");
  });

  it("instantes inválidos → datos_invalidos", async () => {
    const t = await crearTenant();
    expect(await codigoDe(reservar(t, { inicio: new Date("nope") }))).toBe("datos_invalidos");
    expect(await codigoDe(reservar(t, { ahora: new Date("nope") }))).toBe("datos_invalidos");
  });
});

describe("reservarTurno: concurrencia (S1, riesgo 4)", () => {
  it("N reservas en paralelo del mismo horario y profesional: exactamente una gana, el resto HorarioOcupadoError", async () => {
    const t = await crearTenant();
    const N = 8;
    for (let ronda = 0; ronda < 5; ronda++) {
      const inicio = local(LUNES, `${String(10 + ronda).padStart(2, "0")}:00`);
      const resultados = await Promise.allSettled(
        Array.from({ length: N }, () => reservar(t, { inicio })),
      );
      const ok = resultados.filter((r) => r.status === "fulfilled");
      const fallas = resultados.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(ok, `ronda ${ronda}`).toHaveLength(1);
      expect(fallas, `ronda ${ronda}`).toHaveLength(N - 1);
      for (const f of fallas) {
        // Ningún 23P01 / 40P01 crudo se filtra: siempre el error de dominio.
        expect(f.reason, `ronda ${ronda}: ${String(f.reason)}`).toBeInstanceOf(HorarioOcupadoError);
      }
      const filas = await q(
        "select 1 from turno where negocio_id = $1 and inicio = $2 and estado = 'reservado'",
        [t.negocioId, inicio.toISOString()],
      );
      expect(filas).toHaveLength(1);
    }
  });

  it('"cualquiera" en paralelo con 2 profesionales: dos ganan con profesionales distintos, el resto HorarioOcupadoError', async () => {
    const t = await crearTenant();
    for (let ronda = 0; ronda < 3; ronda++) {
      const inicio = local(LUNES, `${String(14 + ronda).padStart(2, "0")}:00`);
      const resultados = await Promise.allSettled(
        Array.from({ length: 6 }, () => reservar(t, { inicio, profesionalId: "cualquiera" })),
      );
      const ok = resultados.filter(
        (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof reservar>>> =>
          r.status === "fulfilled",
      );
      const fallas = resultados.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(ok, `ronda ${ronda}`).toHaveLength(2);
      expect(new Set(ok.map((r) => r.value.profesionalId)).size).toBe(2);
      for (const f of fallas) {
        expect(f.reason, `ronda ${ronda}: ${String(f.reason)}`).toBeInstanceOf(HorarioOcupadoError);
      }
    }
  });

  it("reservas solapadas que se esperan entre sí (deadlock 40P01) también terminan en HorarioOcupadoError", async () => {
    const t = await crearTenant();
    // Inicios desfasados 15 min con el mismo profesional: se solapan entre sí.
    for (let ronda = 0; ronda < 4; ronda++) {
      const base = 10 + ronda * 2;
      const inicios = [0, 15, 0, 15, 0, 15].map((m) =>
        local(LUNES, `${String(base).padStart(2, "0")}:${String(m).padStart(2, "0")}`),
      );
      const resultados = await Promise.allSettled(inicios.map((inicio) => reservar(t, { inicio })));
      const ok = resultados.filter((r) => r.status === "fulfilled");
      expect(ok, `ronda ${ronda}`).toHaveLength(1);
      for (const r of resultados) {
        if (r.status === "rejected") {
          expect(r.reason, `ronda ${ronda}: ${String(r.reason)}`).toBeInstanceOf(
            HorarioOcupadoError,
          );
        }
      }
    }
  });
});

describe("cancelarTurno (S1, S10)", () => {
  it("cancela, libera el horario y devuelve si la seña es reembolsable", async () => {
    const t = await crearTenant();
    const turno = await reservar(t);
    const ahora = local(LUNES, "09:00"); // 1 h antes: dentro de las 24 h
    const r = await cancelarTurno(appDb, asStaff(t), { turnoId: turno.id, ahora });
    expect(r.turno).toMatchObject({ id: turno.id, estado: "cancelado" });
    expect(iso(r.turno.canceladoAt)).toBe(ahora.toISOString());
    expect(r.reembolsable).toBe(false);
    expect(r.reembolso).toBe(0);
    const [fila] = await turnosDe(t);
    expect(fila).toMatchObject({ estado: "cancelado" });
    // El horario vuelve a estar libre.
    const otro = await reservar(t, { ahora: local(LUNES, "08:00") });
    expect(otro.profesionalId).toBe(t.profesionalA);
    expect(otro.id).not.toBe(turno.id);
  });

  it("el límite de reembolso: exactamente N horas antes cuenta, un minuto menos no", async () => {
    const t = await crearTenant();
    const a = await reservar(t, { inicio: local(LUNES, "14:00") });
    const b = await reservar(t, { inicio: local(LUNES, "15:00") });
    const justo = await cancelarTurno(appDb, asStaff(t), {
      turnoId: a.id,
      ahora: local("2030-01-06", "14:00"), // exactamente 24 h antes
    });
    expect(justo.reembolsable).toBe(true);
    expect(justo.reembolso).toBe(3000);
    const tarde = await cancelarTurno(appDb, asStaff(t), {
      turnoId: b.id,
      ahora: local("2030-01-06", "15:01"), // 23 h 59 min antes
    });
    expect(tarde.reembolsable).toBe(false);
    expect(tarde.reembolso).toBe(0);
  });

  it("usa reembolsable_hasta_horas del negocio", async () => {
    const t = await crearTenant();
    await q("update config_turnos set sena_reembolsable_hasta_horas = 2 where negocio_id = $1", [
      t.negocioId,
    ]);
    const turno = await reservar(t, { inicio: local(LUNES, "14:00") });
    const r = await cancelarTurno(appDb, asStaff(t), {
      turnoId: turno.id,
      ahora: local(LUNES, "12:00"),
    });
    expect(r.reembolsable).toBe(true);
  });

  it("cancelar dos veces, un turno pasado o inexistente → error de dominio, sin cambios", async () => {
    const t = await crearTenant();
    const turno = await reservar(t);
    await cancelarTurno(appDb, asStaff(t), { turnoId: turno.id, ahora: AHORA });
    const antes = await turnosDe(t);
    expect(
      await codigoDe(cancelarTurno(appDb, asStaff(t), { turnoId: turno.id, ahora: AHORA })),
    ).toBe("turno_ya_cancelado");

    const pasado = await reservar(t, { inicio: local(LUNES, "15:00") });
    expect(
      await codigoDe(
        cancelarTurno(appDb, asStaff(t), { turnoId: pasado.id, ahora: local(LUNES, "15:00") }),
      ),
    ).toBe("turno_pasado");
    expect(
      await codigoDe(
        cancelarTurno(appDb, asStaff(t), { turnoId: pasado.id, ahora: local(LUNES, "18:00") }),
      ),
    ).toBe("turno_pasado");
    expect(
      await codigoDe(cancelarTurno(appDb, asStaff(t), { turnoId: randomUUID(), ahora: AHORA })),
    ).toBe("turno_no_encontrado");
    // Completado/ausente no se cancelan.
    await q("update turno set estado = 'completado' where id = $1", [pasado.id]);
    expect(
      await codigoDe(cancelarTurno(appDb, asStaff(t), { turnoId: pasado.id, ahora: AHORA })),
    ).toBe("turno_no_cancelable");

    const despues = await turnosDe(t);
    expect(despues[0]).toEqual(antes[0]);
  });

  it("cancelaciones concurrentes del mismo turno: una gana, las otras reciben turno_ya_cancelado", async () => {
    const t = await crearTenant();
    const turno = await reservar(t);
    const resultados = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        cancelarTurno(appDb, asStaff(t), { turnoId: turno.id, ahora: AHORA }),
      ),
    );
    expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of resultados) {
      if (r.status === "rejected") {
        expect((r.reason as ReservaError).codigo).toBe("turno_ya_cancelado");
      }
    }
  });
});

describe("reprogramarTurno (S2)", () => {
  it("mueve el turno: cancela el viejo y crea el nuevo con el mismo precio y seña (snapshot)", async () => {
    const t = await crearTenant();
    const original = await reservar(t, { inicio: local(LUNES, "10:00") });
    await q("update servicio set precio = 9999 where id = $1", [t.corte]);
    const r = await reprogramarTurno(appDb, asStaff(t), {
      turnoId: original.id,
      nuevoInicio: local(LUNES, "16:00"),
      ahora: AHORA,
    });
    expect(r.anterior).toMatchObject({ id: original.id, estado: "cancelado" });
    expect(r.nuevo).toMatchObject({
      estado: "reservado",
      profesionalId: t.profesionalA,
      servicioId: t.corte,
      clienteNombre: "María Pérez",
      clienteTelefono: "+54 9 11 5555-0000",
      precio: 7000, // no se recalcula con el precio actual
      senaMonto: 3000,
    });
    expect(r.nuevo.id).not.toBe(original.id);
    expect(iso(r.nuevo.inicio)).toBe(local(LUNES, "16:00").toISOString());
    expect(iso(r.nuevo.fin)).toBe(local(LUNES, "16:30").toISOString());
    const filas = await turnosDe(t);
    expect(filas.map((f) => f.estado)).toEqual(["cancelado", "reservado"]);
  });

  it("puede moverse a un horario que solapa con su propio horario y cambiar de profesional", async () => {
    const t = await crearTenant();
    const original = await reservar(t, { inicio: local(LUNES, "10:00") });
    const corrido = await reprogramarTurno(appDb, asStaff(t), {
      turnoId: original.id,
      nuevoInicio: local(LUNES, "10:15"),
      ahora: AHORA,
    });
    expect(corrido.nuevo.profesionalId).toBe(t.profesionalA);
    const otro = await reprogramarTurno(appDb, asStaff(t), {
      turnoId: corrido.nuevo.id,
      nuevoInicio: local(LUNES, "10:15"),
      profesionalId: t.profesionalB,
      ahora: AHORA,
    });
    expect(otro.nuevo.profesionalId).toBe(t.profesionalB);
    // El horario de A quedó libre.
    await reservar(t, { inicio: local(LUNES, "10:15"), profesionalId: t.profesionalA });
  });

  it("si el nuevo horario está ocupado, falla y el turno original queda intacto", async () => {
    const t = await crearTenant();
    const original = await reservar(t, { inicio: local(LUNES, "10:00") });
    await reservar(t, { inicio: local(LUNES, "12:00") });
    const antes = await turnosDe(t);
    const error = await rechazo(
      reprogramarTurno(appDb, asStaff(t), {
        turnoId: original.id,
        nuevoInicio: local(LUNES, "12:15"),
        ahora: AHORA,
      }),
    );
    expect(error).toBeInstanceOf(HorarioOcupadoError);
    expect(await turnosDe(t)).toEqual(antes);
    expect((await turnosDe(t))[0]).toMatchObject({ id: original.id, estado: "reservado" });
  });

  it("si el nuevo horario no está disponible, falla y el turno original queda intacto", async () => {
    const t = await crearTenant();
    const original = await reservar(t, { inicio: local(LUNES, "10:00") });
    const antes = await turnosDe(t);
    for (const nuevoInicio of [
      local(LUNES, "21:00"),
      local(LUNES, "10:07"),
      local("2030-01-12", "11:00"),
    ]) {
      expect(
        await codigoDe(
          reprogramarTurno(appDb, asStaff(t), { turnoId: original.id, nuevoInicio, ahora: AHORA }),
        ),
      ).toBe("horario_no_disponible");
    }
    expect(
      await codigoDe(
        reprogramarTurno(appDb, asStaff(t), {
          turnoId: original.id,
          nuevoInicio: local(LUNES, "11:00"),
          profesionalId: randomUUID(),
          ahora: AHORA,
        }),
      ),
    ).toBe("profesional_no_disponible");
    expect(await turnosDe(t)).toEqual(antes);
  });

  it("no reprograma turnos cancelados, pasados ni inexistentes", async () => {
    const t = await crearTenant();
    const turno = await reservar(t);
    const intento = (turnoId: string, ahora: Date) =>
      reprogramarTurno(appDb, asStaff(t), {
        turnoId,
        nuevoInicio: local(LUNES, "16:00"),
        ahora,
      });
    expect(await codigoDe(intento(turno.id, local(LUNES, "11:00")))).toBe("turno_pasado");
    expect(await codigoDe(intento(randomUUID(), AHORA))).toBe("turno_no_encontrado");
    await cancelarTurno(appDb, asStaff(t), { turnoId: turno.id, ahora: AHORA });
    expect(await codigoDe(intento(turno.id, AHORA))).toBe("turno_ya_cancelado");
    expect(await turnosDe(t)).toHaveLength(1);
  });
});

describe("aislamiento entre negocios (S12, riesgo 2)", () => {
  it("el negocio A no puede reservar con el servicio o el profesional de B", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    expect(await codigoDe(reservar(a, { servicioId: b.corte }))).toBe("servicio_no_disponible");
    expect(await codigoDe(reservar(a, { profesionalId: b.profesionalA }))).toBe(
      "profesional_no_disponible",
    );
    expect(
      await codigoDe(
        consultarDisponibilidad(appDb, asStaff(a), {
          servicioId: b.corte,
          profesionalId: "cualquiera",
          desde: LUNES,
          hasta: LUNES,
          ahora: AHORA,
        }),
      ),
    ).toBe("servicio_no_disponible");
    expect(await turnosDe(a)).toHaveLength(0);
    expect(await turnosDe(b)).toHaveLength(0);
  });

  it("un usuario sin membresía en el negocio activo no ve ni reserva nada", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const intruso = { usuarioId: a.staff, negocioId: b.negocioId };
    expect(
      await codigoDe(
        reservarTurno(appDb, intruso, {
          servicioId: b.corte,
          profesionalId: b.profesionalA,
          inicio: local(LUNES, "10:00"),
          cliente: CLIENTE,
          ahora: AHORA,
        }),
      ),
    ).toBe("servicio_no_disponible");
    expect(await turnosDe(b)).toHaveLength(0);
  });

  it("el negocio A no puede cancelar ni reprogramar turnos de B", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const delB = await reservar(b);
    const antes = await turnosDe(b);
    expect(
      await codigoDe(cancelarTurno(appDb, asOwner(a), { turnoId: delB.id, ahora: AHORA })),
    ).toBe("turno_no_encontrado");
    expect(
      await codigoDe(
        reprogramarTurno(appDb, asOwner(a), {
          turnoId: delB.id,
          nuevoInicio: local(LUNES, "16:00"),
          ahora: AHORA,
        }),
      ),
    ).toBe("turno_no_encontrado");
    // Tampoco apuntando el contexto activo a B sin ser miembro.
    expect(
      await codigoDe(
        cancelarTurno(
          appDb,
          { usuarioId: a.owner, negocioId: b.negocioId },
          { turnoId: delB.id, ahora: AHORA },
        ),
      ),
    ).toBe("turno_no_encontrado");
    expect(await turnosDe(b)).toEqual(antes);
    expect(await turnosDe(a)).toHaveLength(0);
  });

  it("reprogramar un turno propio hacia el profesional de otro negocio se rechaza y no cambia nada", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const propio = await reservar(a);
    const antes = await turnosDe(a);
    expect(
      await codigoDe(
        reprogramarTurno(appDb, asStaff(a), {
          turnoId: propio.id,
          nuevoInicio: local(LUNES, "16:00"),
          profesionalId: b.profesionalA,
          ahora: AHORA,
        }),
      ),
    ).toBe("profesional_no_disponible");
    expect(await turnosDe(a)).toEqual(antes);
  });
});

// ---------------------------------------------------------------------------
// Fix del verificador: pg_temp, serialización por profesional, estados, errores
// ---------------------------------------------------------------------------

describe("B1: pg_temp no puede esconder las tablas del trigger (S2)", () => {
  const ini = local(LUNES, "10:00");
  const iso30 = (min: number) => new Date(ini.getTime() + min * 60_000).toISOString();

  function insertar(t: Tenant, profesionalId: string, finMin = 30) {
    return sql`insert into public.turno (negocio_id,profesional_id,servicio_id,cliente_nombre,cliente_telefono,inicio,fin,ocupado_hasta,precio,sena_monto)
      values (${t.negocioId},${profesionalId},${t.corte},'H','+5491100000000',${ini.toISOString()},${iso30(finMin)},${iso30(finMin)},7000,3000)`;
  }

  it("una tabla temporal profesional no esquiva 'profesional inactivo'", async () => {
    const t = await crearTenant();
    await q("update profesional set activo=false where id=$1", [t.profesionalB]);
    await expect(
      withTenant(appDb, asStaff(t), async (tx) => {
        await tx.execute(
          sql`create temp table profesional on commit drop as select * from public.profesional where id=${t.profesionalB}`,
        );
        await tx.execute(sql`update profesional set activo=true`);
        await tx.execute(insertar(t, t.profesionalB));
      }),
    ).rejects.toMatchObject({ cause: { code: "23514" } });
    expect(await turnosDe(t)).toHaveLength(0);
  });

  it("una tabla temporal servicio no esquiva la duración real", async () => {
    const t = await crearTenant();
    await expect(
      withTenant(appDb, asStaff(t), async (tx) => {
        await tx.execute(
          sql`create temp table servicio on commit drop as select * from public.servicio where id=${t.corte}`,
        );
        await tx.execute(sql`update servicio set duracion_min = 45`);
        await tx.execute(insertar(t, t.profesionalA, 45));
      }),
    ).rejects.toMatchObject({ cause: { code: "23514" } });
    expect(await turnosDe(t)).toHaveLength(0);
  });

  it("una tabla temporal profesional_servicio no habilita a un profesional no calificado", async () => {
    const t = await crearTenant();
    const carla = randomUUID();
    await q("insert into profesional (id, negocio_id, nombre) values ($1, $2, 'Carla')", [
      carla,
      t.negocioId,
    ]);
    await expect(
      withTenant(appDb, asStaff(t), async (tx) => {
        await tx.execute(
          sql`create temp table profesional_servicio on commit drop as select * from public.profesional_servicio where false`,
        );
        await tx.execute(
          sql`insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values (${t.negocioId}, ${carla}, ${t.corte})`,
        );
        await tx.execute(insertar(t, carla));
      }),
    ).rejects.toMatchObject({ cause: { code: "23514" } });
    expect(await turnosDe(t)).toHaveLength(0);
  });
});

describe("B2: reservas serializadas por profesional (riesgo 4)", () => {
  // Weekdays 2030-01-07 … 2030-01-16, each round on a day nobody touched.
  const DIAS = [
    "2030-01-07",
    "2030-01-08",
    "2030-01-09",
    "2030-01-10",
    "2030-01-11",
    "2030-01-14",
    "2030-01-15",
    "2030-01-16",
  ];
  const ahoraDe = (dia: string) => new Date(local(dia, "12:00").getTime() - 86_400_000);

  it("8 rondas de 8 reservas paralelas del mismo horario: una gana, el resto HorarioOcupadoError, cada ronda < 3 s", async () => {
    const t = await crearTenant();
    for (const [i, dia] of DIAS.entries()) {
      const inicio = local(dia, "11:00");
      const t0 = Date.now();
      const resultados = await Promise.allSettled(
        Array.from({ length: 8 }, () => reservar(t, { inicio, ahora: ahoraDe(dia) })),
      );
      const ms = Date.now() - t0;
      expect(ms, `ronda ${i}: ${ms} ms`).toBeLessThan(3000);
      expect(
        resultados.filter((r) => r.status === "fulfilled"),
        `ronda ${i}`,
      ).toHaveLength(1);
      for (const r of resultados) {
        if (r.status === "rejected") expect(r.reason).toBeInstanceOf(HorarioOcupadoError);
      }
    }
  }, 60_000);

  it('"cualquiera" con 2 profesionales: 8 rondas de 8 reservas paralelas, exactamente 2 ganan, cada ronda < 3 s', async () => {
    const t = await crearTenant();
    for (const [i, dia] of DIAS.entries()) {
      const inicio = local(dia, "15:00");
      const t0 = Date.now();
      const resultados = await Promise.allSettled(
        Array.from({ length: 8 }, () =>
          reservar(t, { inicio, ahora: ahoraDe(dia), profesionalId: "cualquiera" }),
        ),
      );
      const ms = Date.now() - t0;
      expect(ms, `ronda ${i}: ${ms} ms`).toBeLessThan(3000);
      const ok = resultados.filter(
        (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof reservar>>> =>
          r.status === "fulfilled",
      );
      expect(ok, `ronda ${i}`).toHaveLength(2);
      expect(new Set(ok.map((r) => r.value.profesionalId)).size).toBe(2);
      for (const r of resultados) {
        if (r.status === "rejected") expect(r.reason).toBeInstanceOf(HorarioOcupadoError);
      }
    }
  }, 60_000);
});

describe("A2: máquina de estados de turno en la base", () => {
  async function turnoEn(t: Tenant, estado = "reservado"): Promise<string> {
    const rows = await q(
      `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono,
                          inicio, fin, ocupado_hasta, precio, sena_monto, estado, cancelado_at)
       values ($1, $2, $3, 'C', '+5491100000000', $4, $5, $5, 7000, 3000, $6::turno_estado, $7::timestamptz)
       returning id`,
      [
        t.negocioId,
        t.profesionalA,
        t.corte,
        local(LUNES, "10:00").toISOString(),
        local(LUNES, "10:30").toISOString(),
        estado,
        estado === "cancelado" ? new Date().toISOString() : null,
      ],
    );
    return String(rows[0]?.id);
  }

  const actualizar = (t: Tenant, id: string, set: string) =>
    withTenant(appDb, asStaff(t), (tx) =>
      tx.execute(sql.raw(`update turno set ${set} where id = '${id}'`)),
    );

  it("reservado → cancelado (con cancelado_at), completado y ausente están permitidos", async () => {
    const t = await crearTenant();
    for (const set of [
      "estado = 'cancelado', cancelado_at = now()",
      "estado = 'completado'",
      "estado = 'ausente'",
    ]) {
      const id = await turnoEn(t);
      const r = await actualizar(t, id, set);
      expect(r.rowCount, set).toBe(1);
      await q("delete from turno where id = $1", [id]);
    }
  });

  it("cancelado sin cancelado_at, o cancelado_at en otro estado → 23514 (turno_estado_transicion)", async () => {
    const t = await crearTenant();
    const id = await turnoEn(t);
    expect(await constraintOf(actualizar(t, id, "estado = 'cancelado'"))).toBe(
      "turno_estado_transicion",
    );
    expect(
      await constraintOf(actualizar(t, id, "estado = 'completado', cancelado_at = now()")),
    ).toBe("turno_estado_transicion");
    expect(await constraintOf(actualizar(t, id, "cancelado_at = now()"))).toBe(
      "turno_estado_transicion",
    );
  });

  it.each(["cancelado", "completado", "ausente"])(
    "desde %s no hay vuelta atrás: ni a reservado ni a otro estado",
    async (desde) => {
      const t = await crearTenant();
      const id = await turnoEn(t, desde);
      for (const set of [
        "estado = 'reservado'",
        "estado = 'reservado', cancelado_at = null",
        "estado = 'cancelado', cancelado_at = now()",
        "estado = 'completado'",
        "estado = 'ausente'",
      ]) {
        if (set.includes(`'${desde}'`) && !set.includes("reservado")) continue; // mismo estado
        expect(await constraintOf(actualizar(t, id, set)), `${desde} → ${set}`).toBe(
          "turno_estado_transicion",
        );
      }
      expect((await q("select estado from turno where id = $1", [id]))[0]?.estado).toBe(desde);
    },
  );

  it("un turno cancelado no se puede reactivar aunque el horario siga libre", async () => {
    const t = await crearTenant();
    const id = await turnoEn(t, "cancelado");
    expect(await sqlstate(actualizar(t, id, "estado = 'reservado'"))).toBe("23514");
  });
});

describe("A4: errores del trigger no filtran datos del cliente", () => {
  it("un 23514 del trigger se traduce a ReservaError reserva_invalida sin texto de la consulta", () => {
    const crudo = Object.assign(
      new Error(
        "Failed query: insert into turno (...) values (...) params: María Pérez,+54 9 11 5555-0000",
      ),
      {
        cause: Object.assign(new Error("fin must be inicio + 30 minutes"), {
          code: "23514",
          constraint: "turno_duracion_servicio",
        }),
      },
    );
    const error = traducirErrorReserva(crudo);
    expect(error).toBeInstanceOf(ReservaError);
    expect((error as ReservaError).codigo).toBe("reserva_invalida");
    const visible = `${(error as Error).message} ${JSON.stringify(error)} ${(error as Error).cause ?? ""}`;
    expect(visible).not.toContain("Failed query");
    expect(visible).not.toContain("María");
    expect(visible).not.toContain("5555");
    expect(visible).toContain("turno_duracion_servicio");
  });

  it.each(["23503", "P0001", "40001"])(
    "cualquier otro error de la base (%s) se vuelve genérico y no filtra la consulta ni el cliente",
    (code) => {
      const crudo = Object.assign(
        new Error(
          "Failed query: insert into turno (...) values (...) params: María Pérez,+54 9 11 5555-0000",
        ),
        { cause: Object.assign(new Error("detalle interno"), { code }) },
      );
      const error = traducirErrorReserva(crudo);
      expect(error).toBeInstanceOf(ReservaError);
      expect((error as ReservaError).codigo).toBe("error_base");
      const visible = `${(error as Error).message} ${JSON.stringify(error)} ${String((error as Error).cause ?? "")}`;
      expect(visible).not.toContain("Failed query");
      expect(visible).not.toContain("María");
      expect(visible).not.toContain("5555");
      expect(visible).not.toContain("detalle interno");
    },
  );

  it("un error de drizzle sin SQLSTATE tampoco filtra la consulta", () => {
    const crudo = new Error("Failed query: insert into turno params: María,5555");
    const error = traducirErrorReserva(crudo);
    expect(error).toBeInstanceOf(ReservaError);
    expect((error as Error).message).not.toContain("María");
  });

  it("23P01 y 40P01 siguen siendo HorarioOcupadoError y otros errores pasan intactos", () => {
    expect(traducirErrorReserva({ cause: { code: "23P01" } })).toBeInstanceOf(HorarioOcupadoError);
    expect(traducirErrorReserva({ code: "40P01" })).toBeInstanceOf(HorarioOcupadoError);
    const otro = new Error("boom");
    expect(traducirErrorReserva(otro)).toBe(otro);
  });
});
