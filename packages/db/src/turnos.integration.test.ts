import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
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
type Tx = NodePgDatabase<typeof schema>;

let adminPool: Pool;
let adminDbPool: Pool;
let adminDb: Db;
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

const BASE = Date.UTC(2030, 0, 7, 10, 0, 0); // a Monday, 10:00 UTC
const at = (minutes: number): string => new Date(BASE + minutes * 60_000).toISOString();

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
  profesionalId: string;
  profesional2Id: string;
  servicioId: string;
  /** Servicios que realizan ambos profesionales, por "duración/margen" en minutos. */
  servicios: Record<string, string>;
}

async function q(text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const result = await adminDbPool.query(text, params);
  return result.rows;
}

async function crearTenant(): Promise<Tenant> {
  const owner = randomUUID();
  const staff = randomUUID();
  const negocioId = randomUUID();
  await q("insert into usuario (id, email) values ($1, $2), ($3, $4)", [
    owner,
    `owner-${owner}@turnia.test`,
    staff,
    `staff-${staff}@turnia.test`,
  ]);
  await q("insert into negocio (id, nombre, rubro) values ($1, 'Negocio', 'spa')", [negocioId]);
  await q(
    "insert into membresia (usuario_id, negocio_id, rol) values ($1, $3, 'owner'), ($2, $3, 'staff')",
    [owner, staff, negocioId],
  );
  const profesionalId = randomUUID();
  const profesional2Id = randomUUID();
  const servicioId = randomUUID();
  await q(
    "insert into profesional (id, negocio_id, nombre) values ($1, $3, 'Pro 1'), ($2, $3, 'Pro 2')",
    [profesionalId, profesional2Id, negocioId],
  );
  await q(
    "insert into servicio (id, negocio_id, nombre, duracion_min, precio) values ($1, $2, 'Corte', 30, 7000)",
    [servicioId, negocioId],
  );
  // La base ata fin/ocupado_hasta a la duración y el margen del servicio y exige
  // que el profesional lo realice (0010): los turnos se siembran con servicios
  // reales de cada duración/margen.
  const servicioMargenId = randomUUID();
  await q(
    "insert into servicio (id, negocio_id, nombre, duracion_min, precio, margen_min) values ($1, $2, 'Color', 60, 7000, 10)",
    [servicioMargenId, negocioId],
  );
  for (const profId of [profesionalId, profesional2Id]) {
    for (const sId of [servicioId, servicioMargenId]) {
      await q(
        "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3) on conflict do nothing",
        [negocioId, profId, sId],
      );
    }
  }
  return {
    negocioId,
    owner,
    staff,
    profesionalId,
    profesional2Id,
    servicioId,
    servicios: { "30/0": servicioId, "60/10": servicioMargenId },
  };
}

interface TurnoOpts {
  profesionalId?: string;
  inicio: number;
  duracion?: number;
  margen?: number;
  estado?: string;
}

const INSERT_TURNO = `
  insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono,
                     inicio, fin, ocupado_hasta, estado, precio, sena_monto)
  values ($1, $2, $3, 'Cliente', '+5491100000000', $4::timestamptz,
          $4::timestamptz + make_interval(mins => $5),
          $4::timestamptz + make_interval(mins => $5 + $6), $7, 7000, 0)
  returning id`;

function turnoParams(t: Tenant, o: TurnoOpts): unknown[] {
  return [
    t.negocioId,
    o.profesionalId ?? t.profesionalId,
    t.servicios[`${o.duracion ?? 30}/${o.margen ?? 0}`] ?? t.servicioId,
    at(o.inicio),
    o.duracion ?? 30,
    o.margen ?? 0,
    o.estado ?? "reservado",
  ];
}

async function turnoAdmin(t: Tenant, o: TurnoOpts): Promise<string> {
  const rows = await q(INSERT_TURNO, turnoParams(t, o));
  return String(rows[0]?.id);
}

const asOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const asStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);

  const dbUrl = withDatabase(adminUrl, testDbName);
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

// ---------------------------------------------------------------------------
// Aislamiento multi-tenant (S12)
// ---------------------------------------------------------------------------

const TENANT_TABLES = [
  "config_turnos",
  "servicio",
  "profesional",
  "profesional_servicio",
  "franja_horaria",
  "bloqueo",
  "turno",
] as const;

/** Rows of every tenant table for a negocio, seeded through the admin connection. */
async function sembrarTodo(t: Tenant): Promise<void> {
  await q("insert into config_turnos (negocio_id) values ($1)", [t.negocioId]);
  await q(
    "insert into franja_horaria (negocio_id, profesional_id, dia_semana, desde, hasta) values ($1, $2, 1, '10:00', '13:00')",
    [t.negocioId, t.profesionalId],
  );
  await q(
    "insert into bloqueo (negocio_id, profesional_id, inicio, fin, motivo) values ($1, null, $2, $3, 'Vacaciones')",
    [t.negocioId, at(0), at(600)],
  );
  await turnoAdmin(t, { inicio: 0 });
}

async function contar(
  tx: Tx,
  tabla: (typeof TENANT_TABLES)[number],
  negocioId: string,
): Promise<number> {
  const r = await tx.execute(
    sql`select count(*)::int as n from ${sql.identifier(tabla)} where negocio_id = ${negocioId}`,
  );
  return Number(r.rows[0]?.n);
}

describe("RLS: aislamiento entre negocios", () => {
  it.each(TENANT_TABLES)("%s: un negocio no lee las filas de otro", async (tabla) => {
    const a = await crearTenant();
    const b = await crearTenant();
    await sembrarTodo(a);
    await sembrarTodo(b);

    await withTenant(appDb, asOwner(a), async (tx) => {
      expect(await contar(tx, tabla, a.negocioId)).toBeGreaterThan(0);
      expect(await contar(tx, tabla, b.negocioId)).toBe(0);
    });
    // Same usuario, but pointing the active tenant at B (not a member): nothing.
    await withTenant(appDb, { usuarioId: a.owner, negocioId: b.negocioId }, async (tx) => {
      expect(await contar(tx, tabla, b.negocioId)).toBe(0);
      expect(await contar(tx, tabla, a.negocioId)).toBe(0);
    });
  });

  it("sin contexto de tenant no se ve ninguna fila (fail closed)", async () => {
    const a = await crearTenant();
    await sembrarTodo(a);
    for (const tabla of TENANT_TABLES) {
      const r = await appDb.execute(
        sql`select count(*)::int as n from ${sql.identifier(tabla)} where negocio_id = ${a.negocioId}`,
      );
      expect(Number(r.rows[0]?.n)).toBe(0);
    }
  });

  it("un negocio no puede insertar filas con el negocio_id de otro", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const inserts: [string, ReturnType<typeof sql>][] = [
      ["config_turnos", sql`insert into config_turnos (negocio_id) values (${b.negocioId})`],
      [
        "servicio",
        sql`insert into servicio (negocio_id, nombre, duracion_min, precio) values (${b.negocioId}, 'X', 30, 1)`,
      ],
      [
        "profesional",
        sql`insert into profesional (negocio_id, nombre) values (${b.negocioId}, 'X')`,
      ],
      [
        "profesional_servicio",
        sql`insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values (${b.negocioId}, ${b.profesionalId}, ${b.servicioId})`,
      ],
      [
        "franja_horaria",
        sql`insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values (${b.negocioId}, 2, '10:00', '12:00')`,
      ],
      [
        "bloqueo",
        sql`insert into bloqueo (negocio_id, inicio, fin) values (${b.negocioId}, ${at(0)}, ${at(60)})`,
      ],
      [
        "turno",
        sql`insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, precio, sena_monto)
            values (${b.negocioId}, ${b.profesionalId}, ${b.servicioId}, 'C', '1', ${at(0)}, ${at(30)}, ${at(30)}, 'reservado', 1, 0)`,
      ],
    ];
    // turno: el trigger de 0010 corre antes que el WITH CHECK de RLS y, sin ver el
    // servicio/profesional del otro negocio, rechaza con 23514 (también cerrado).
    const esperado = (tabla: string): string => (tabla === "turno" ? "23514" : "42501");
    for (const [tabla, stmt] of inserts) {
      // Active tenant is A, row says B.
      expect(
        await sqlstate(withTenant(appDb, asOwner(a), (tx) => tx.execute(stmt))),
        `${tabla} (contexto A)`,
      ).toBe(esperado(tabla));
      // Active tenant is B but the usuario is not a member of B.
      expect(
        await sqlstate(
          withTenant(appDb, { usuarioId: a.owner, negocioId: b.negocioId }, (tx) =>
            tx.execute(stmt),
          ),
        ),
        `${tabla} (no miembro)`,
      ).toBe(esperado(tabla));
    }
    expect(await q("select 1 from servicio where negocio_id = $1", [b.negocioId])).toHaveLength(2);
    expect(await q("select 1 from turno where negocio_id = $1", [b.negocioId])).toHaveLength(0);
  });

  it("un negocio no puede modificar ni borrar filas de otro", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    await sembrarTodo(b);

    await withTenant(appDb, asOwner(a), async (tx) => {
      const upd = await tx.execute(
        sql`update servicio set nombre = 'Hack' where id = ${b.servicioId}`,
      );
      expect(upd.rowCount).toBe(0);
      const del = await tx.execute(sql`delete from profesional where id = ${b.profesionalId}`);
      expect(del.rowCount).toBe(0);
      const updTurno = await tx.execute(
        sql`update turno set estado = 'cancelado' where negocio_id = ${b.negocioId}`,
      );
      expect(updTurno.rowCount).toBe(0);
      const updCfg = await tx.execute(
        sql`update config_turnos set atiende_feriados = true where negocio_id = ${b.negocioId}`,
      );
      expect(updCfg.rowCount).toBe(0);
    });

    expect((await q("select nombre from servicio where id = $1", [b.servicioId]))[0]?.nombre).toBe(
      "Corte",
    );
    expect(await q("select 1 from profesional where id = $1", [b.profesionalId])).toHaveLength(1);
    expect(
      (await q("select estado from turno where negocio_id = $1", [b.negocioId]))[0]?.estado,
    ).toBe("reservado");
  });

  it("un turno no puede referenciar el profesional o servicio de otro negocio", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const intento = (profesionalId: string, servicioId: string) =>
      sql`insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, precio, sena_monto)
          values (${a.negocioId}, ${profesionalId}, ${servicioId}, 'C', '1', ${at(0)}, ${at(30)}, ${at(30)}, 'reservado', 1, 0)`;

    // Through the app role…
    expect(
      await sqlstate(
        withTenant(appDb, asStaff(a), (tx) => tx.execute(intento(b.profesionalId, a.servicioId))),
      ),
    ).toBe("23514"); // el trigger de 0010 corre antes que la FK
    expect(
      await sqlstate(
        withTenant(appDb, asStaff(a), (tx) => tx.execute(intento(a.profesionalId, b.servicioId))),
      ),
    ).toBe("23514");
    // …and even as the table owner/superuser (trigger disabled in a rolled-back
    // transaction to reach the FK): the composite FKs hold regardless of RLS.
    for (const [profesionalId, servicioId] of [
      [b.profesionalId, a.servicioId],
      [a.profesionalId, b.servicioId],
    ] as const) {
      const c = await adminDbPool.connect();
      try {
        await c.query("begin");
        await c.query("alter table turno disable trigger turno_validar");
        expect(
          await sqlstate(
            c.query(INSERT_TURNO, [
              a.negocioId,
              profesionalId,
              servicioId,
              at(0),
              30,
              0,
              "reservado",
            ]),
          ),
        ).toBe("23503");
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
    // profesional_servicio and franja_horaria obey the same rule.
    expect(
      await sqlstate(
        adminDbPool.query(
          "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
          [a.negocioId, a.profesionalId, b.servicioId],
        ),
      ),
    ).toBe("23503");
    expect(
      await sqlstate(
        adminDbPool.query(
          "insert into franja_horaria (negocio_id, profesional_id, dia_semana, desde, hasta) values ($1, $2, 1, '10:00', '12:00')",
          [a.negocioId, b.profesionalId],
        ),
      ),
    ).toBe("23503");
    expect(
      await sqlstate(
        adminDbPool.query(
          "insert into bloqueo (negocio_id, profesional_id, inicio, fin) values ($1, $2, $3, $4)",
          [a.negocioId, b.profesionalId, at(0), at(60)],
        ),
      ),
    ).toBe("23503");
    expect(await q("select 1 from turno where negocio_id = $1", [a.negocioId])).toHaveLength(0);
  });

  it("un turno no puede moverse a otro negocio (UPDATE de negocio_id)", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const id = await turnoAdmin(a, { inicio: 0 });
    expect(
      await sqlstate(
        withTenant(appDb, asStaff(a), (tx) =>
          tx.execute(sql`update turno set negocio_id = ${b.negocioId} where id = ${id}`),
        ),
      ),
    ).toBeDefined();
    expect((await q("select negocio_id from turno where id = $1", [id]))[0]?.negocio_id).toBe(
      a.negocioId,
    );
  });

  it("profesional.usuario_id solo puede apuntar a un miembro del mismo negocio", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    expect(
      await sqlstate(
        adminDbPool.query(
          "insert into profesional (negocio_id, nombre, usuario_id) values ($1, 'X', $2)",
          [a.negocioId, b.owner],
        ),
      ),
    ).toBe("23503");
    await adminDbPool.query(
      "insert into profesional (negocio_id, nombre, usuario_id) values ($1, 'Staff', $2)",
      [a.negocioId, a.staff],
    );
  });
});

// ---------------------------------------------------------------------------
// Owner vs staff
// ---------------------------------------------------------------------------

describe("RLS: owner configura, staff reserva", () => {
  it("el owner crea y modifica la configuración de su negocio", async () => {
    const a = await crearTenant();
    await withTenant(appDb, asOwner(a), async (tx) => {
      await tx.execute(sql`insert into config_turnos (negocio_id) values (${a.negocioId})`);
      await tx.execute(
        sql`insert into servicio (negocio_id, nombre, duracion_min, precio) values (${a.negocioId}, 'Tintura', 90, 20000)`,
      );
      await tx.execute(
        sql`insert into profesional (negocio_id, nombre) values (${a.negocioId}, 'Nuevo')`,
      );
      await tx.execute(
        sql`insert into profesional_servicio (negocio_id, profesional_id, servicio_id)
            select ${a.negocioId}, ${a.profesionalId}, id from servicio
            where negocio_id = ${a.negocioId} and nombre = 'Tintura'`,
      );
      await tx.execute(
        sql`insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values (${a.negocioId}, 1, '10:00', '13:00')`,
      );
      await tx.execute(
        sql`insert into bloqueo (negocio_id, inicio, fin, motivo) values (${a.negocioId}, ${at(0)}, ${at(60)}, 'Trámite')`,
      );
      const upd = await tx.execute(
        sql`update config_turnos set anticipacion_min_minutos = 120 where negocio_id = ${a.negocioId}`,
      );
      expect(upd.rowCount).toBe(1);
      const del = await tx.execute(sql`delete from bloqueo where negocio_id = ${a.negocioId}`);
      expect(del.rowCount).toBe(1);
    });
    expect(
      (
        await q("select anticipacion_min_minutos as m from config_turnos where negocio_id = $1", [
          a.negocioId,
        ])
      )[0]?.m,
    ).toBe(120);
  });

  it("el staff lee la configuración pero no puede cambiarla", async () => {
    const a = await crearTenant();
    await sembrarTodo(a);

    await withTenant(appDb, asStaff(a), async (tx) => {
      for (const tabla of TENANT_TABLES) {
        expect(await contar(tx, tabla, a.negocioId), tabla).toBeGreaterThan(0);
      }
    });

    const escrituras: [string, ReturnType<typeof sql>][] = [
      ["config insert", sql`insert into config_turnos (negocio_id) values (${a.negocioId})`],
      [
        "servicio insert",
        sql`insert into servicio (negocio_id, nombre, duracion_min, precio) values (${a.negocioId}, 'X', 30, 1)`,
      ],
      [
        "profesional insert",
        sql`insert into profesional (negocio_id, nombre) values (${a.negocioId}, 'X')`,
      ],
      [
        "ps insert",
        sql`insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values (${a.negocioId}, ${a.profesional2Id}, ${a.servicioId})`,
      ],
      [
        "franja insert",
        sql`insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values (${a.negocioId}, 3, '10:00', '12:00')`,
      ],
      [
        "bloqueo insert",
        sql`insert into bloqueo (negocio_id, inicio, fin) values (${a.negocioId}, ${at(0)}, ${at(60)})`,
      ],
    ];
    for (const [nombre, stmt] of escrituras) {
      expect(await sqlstate(withTenant(appDb, asStaff(a), (tx) => tx.execute(stmt))), nombre).toBe(
        "42501",
      );
    }

    const modificaciones = [
      sql`update config_turnos set atiende_feriados = true where negocio_id = ${a.negocioId}`,
      sql`update servicio set precio = 1 where negocio_id = ${a.negocioId}`,
      sql`update profesional set activo = false where negocio_id = ${a.negocioId}`,
      sql`update franja_horaria set hasta = '14:00' where negocio_id = ${a.negocioId}`,
      sql`update bloqueo set motivo = 'x' where negocio_id = ${a.negocioId}`,
      sql`delete from config_turnos where negocio_id = ${a.negocioId}`,
      sql`delete from servicio where negocio_id = ${a.negocioId}`,
      sql`delete from profesional_servicio where negocio_id = ${a.negocioId}`,
      sql`delete from franja_horaria where negocio_id = ${a.negocioId}`,
      sql`delete from bloqueo where negocio_id = ${a.negocioId}`,
    ];
    for (const stmt of modificaciones) {
      const r = await withTenant(appDb, asStaff(a), (tx) => tx.execute(stmt));
      expect(r.rowCount).toBe(0);
    }
    expect((await q("select precio from servicio where id = $1", [a.servicioId]))[0]?.precio).toBe(
      7000,
    );
    expect(
      await q("select 1 from franja_horaria where negocio_id = $1", [a.negocioId]),
    ).toHaveLength(1);
  });

  it("el staff puede reservar y cancelar (UPDATE) pero no borrar turnos", async () => {
    const a = await crearTenant();
    const id = await withTenant(appDb, asStaff(a), async (tx) => {
      const r = await tx.execute(
        sql`insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, precio, sena_monto)
            values (${a.negocioId}, ${a.profesionalId}, ${a.servicioId}, 'Cli', '+54911', ${at(0)}, ${at(30)}, ${at(30)}, 'reservado', 7000, 0) returning id`,
      );
      return String(r.rows[0]?.id);
    });
    const upd = await withTenant(appDb, asStaff(a), (tx) =>
      tx.execute(sql`update turno set estado = 'cancelado', cancelado_at = now() where id = ${id}`),
    );
    expect(upd.rowCount).toBe(1);
    expect(
      await sqlstate(
        withTenant(appDb, asOwner(a), (tx) => tx.execute(sql`delete from turno where id = ${id}`)),
      ),
    ).toBe("42501");
    expect((await q("select estado from turno where id = $1", [id]))[0]?.estado).toBe("cancelado");
  });

  it("un usuario sin membresía en el negocio activo no puede reservar", async () => {
    const a = await crearTenant();
    const extraño = randomUUID();
    await q("insert into usuario (id, email) values ($1, $2)", [
      extraño,
      `x-${extraño}@turnia.test`,
    ]);
    expect(
      await sqlstate(
        withTenant(appDb, { usuarioId: extraño, negocioId: a.negocioId }, (tx) =>
          tx.execute(
            sql`insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, precio, sena_monto)
                values (${a.negocioId}, ${a.profesionalId}, ${a.servicioId}, 'C', '1', ${at(0)}, ${at(30)}, ${at(30)}, 'reservado', 1, 0)`,
          ),
        ),
      ),
    ).toBe("23514"); // sin membresía no ve el servicio: el trigger de 0010 rechaza antes que RLS
  });
});

describe("feriado (tabla global)", () => {
  it("turnia_app lee los feriados pero no puede escribirlos", async () => {
    const a = await crearTenant();
    await q(
      "insert into feriado (fecha, nombre, tipo) values ('2030-05-25', 'Revolución de Mayo', 'nacional') on conflict do nothing",
    );
    const leidos = await withTenant(appDb, asStaff(a), (tx) =>
      tx.execute(sql`select nombre from feriado where fecha = '2030-05-25'`),
    );
    expect(leidos.rows).toEqual([{ nombre: "Revolución de Mayo" }]);
    // Also readable without any tenant context.
    const sinContexto = await appDb.execute(sql`select count(*)::int as n from feriado`);
    expect(Number(sinContexto.rows[0]?.n)).toBeGreaterThan(0);

    for (const stmt of [
      sql`insert into feriado (fecha, nombre, tipo) values ('2030-12-25', 'Navidad', 'nacional')`,
      sql`update feriado set nombre = 'x'`,
      sql`delete from feriado`,
    ]) {
      expect(await sqlstate(withTenant(appDb, asOwner(a), (tx) => tx.execute(stmt)))).toBe("42501");
    }
    expect(await q("select 1 from feriado where fecha = '2030-12-25'")).toHaveLength(0);
    expect((await q("select nombre from feriado where fecha = '2030-05-25'"))[0]?.nombre).toBe(
      "Revolución de Mayo",
    );
  });
});

// ---------------------------------------------------------------------------
// Constraints: doble reserva (S1), franjas, CHECKs
// ---------------------------------------------------------------------------

describe("exclusion constraint: doble reserva", () => {
  it("rechaza turnos solapados del mismo profesional (23P01) sin guardar el segundo", async () => {
    const t = await crearTenant();
    await turnoAdmin(t, { inicio: 0, duracion: 30 }); // [0, 30)
    for (const inicio of [0, 15, 29, -15]) {
      expect(
        await sqlstate(adminDbPool.query(INSERT_TURNO, turnoParams(t, { inicio }))),
        `inicio ${inicio}`,
      ).toBe("23P01");
    }
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(1);
  });

  it("también se rechaza a través de turnia_app", async () => {
    const t = await crearTenant();
    await turnoAdmin(t, { inicio: 0 });
    expect(
      await sqlstate(
        withTenant(appDb, asStaff(t), (tx) =>
          tx.execute(
            sql`insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, precio, sena_monto)
                values (${t.negocioId}, ${t.profesionalId}, ${t.servicioId}, 'C', '1', ${at(10)}, ${at(40)}, ${at(40)}, 'reservado', 1, 0)`,
          ),
        ),
      ),
    ).toBe("23P01");
  });

  it("permite turnos contiguos (el rango es [inicio, ocupado_hasta))", async () => {
    const t = await crearTenant();
    await turnoAdmin(t, { inicio: 30, duracion: 30 }); // [30, 60)
    await turnoAdmin(t, { inicio: 0, duracion: 30 }); // [0, 30) toca por la izquierda
    await turnoAdmin(t, { inicio: 60, duracion: 30 }); // [60, 90) toca por la derecha
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(3);
  });

  it("permite el mismo horario con profesionales distintos", async () => {
    const t = await crearTenant();
    await turnoAdmin(t, { inicio: 0 });
    await turnoAdmin(t, { inicio: 0, profesionalId: t.profesional2Id });
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(2);
  });

  it("un turno cancelado libera el horario y no se puede reactivar (0010: cancelado es final)", async () => {
    const t = await crearTenant();
    const id = await turnoAdmin(t, { inicio: 0 });
    await q("update turno set estado = 'cancelado', cancelado_at = now() where id = $1", [id]);
    await turnoAdmin(t, { inicio: 0 });
    // A cancelled turno never blocks, even several at the same slot.
    await turnoAdmin(t, { inicio: 0, estado: "cancelado" });
    expect(
      await sqlstate(
        adminDbPool.query("update turno set estado = 'reservado' where id = $1", [id]),
      ),
    ).toBe("23514");
    expect((await q("select estado from turno where id = $1", [id]))[0]?.estado).toBe("cancelado");
  });

  it("completado y ausente siguen ocupando el horario", async () => {
    const t = await crearTenant();
    await turnoAdmin(t, { inicio: 0, estado: "completado" });
    await turnoAdmin(t, { inicio: 60, estado: "ausente" });
    expect(await sqlstate(adminDbPool.query(INSERT_TURNO, turnoParams(t, { inicio: 10 })))).toBe(
      "23P01",
    );
    expect(await sqlstate(adminDbPool.query(INSERT_TURNO, turnoParams(t, { inicio: 70 })))).toBe(
      "23P01",
    );
  });

  it("el margen cuenta: ocupado_hasta = fin + margen bloquea el horario siguiente (S11)", async () => {
    const t = await crearTenant();
    await turnoAdmin(t, { inicio: 0, duracion: 60, margen: 10 }); // visible [0, 60), ocupa [0, 70)
    expect(await sqlstate(adminDbPool.query(INSERT_TURNO, turnoParams(t, { inicio: 60 })))).toBe(
      "23P01",
    );
    expect(await sqlstate(adminDbPool.query(INSERT_TURNO, turnoParams(t, { inicio: 65 })))).toBe(
      "23P01",
    );
    await turnoAdmin(t, { inicio: 70 }); // justo al terminar el margen
  });

  it("un cambio de horario por UPDATE ya no es posible: reprogramar es cancelar + insertar (0010)", async () => {
    const t = await crearTenant();
    await turnoAdmin(t, { inicio: 0 });
    const id = await turnoAdmin(t, { inicio: 60 });
    expect(
      await sqlstate(
        adminDbPool.query(
          "update turno set inicio = inicio - interval '45 minutes', fin = fin - interval '45 minutes', ocupado_hasta = ocupado_hasta - interval '45 minutes' where id = $1",
          [id],
        ),
      ),
    ).toBe("23514");
  });

  it("CHECKs de turno: fin > inicio, ocupado_hasta >= fin, estado válido, montos no negativos", async () => {
    const t = await crearTenant();
    const insertar = (
      inicio: number,
      fin: number,
      ocupado: number,
      estado = "reservado",
      precio = 7000,
      sena = 0,
    ) =>
      adminDbPool.query(
        `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, precio, sena_monto)
         values ($1, $2, $3, 'C', '1', $4, $5, $6, $7, $8, $9)`,
        [
          t.negocioId,
          t.profesionalId,
          t.servicioId,
          at(inicio),
          at(fin),
          at(ocupado),
          estado,
          precio,
          sena,
        ],
      );
    expect(await sqlstate(insertar(0, 0, 0))).toBe("23514");
    expect(await sqlstate(insertar(30, 0, 30))).toBe("23514");
    expect(await sqlstate(insertar(0, 30, 20))).toBe("23514");
    expect(await sqlstate(insertar(0, 30, 30, "inventado"))).toBe("22P02");
    expect(await sqlstate(insertar(0, 30, 30, "reservado", -1))).toBe("23514");
    expect(await sqlstate(insertar(0, 30, 30, "reservado", 7000, -1))).toBe("23514");
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(0);
  });
});

describe("exclusion constraint: concurrencia", () => {
  it("dos transacciones que insertan turnos solapados: la segunda espera y falla con 23P01", async () => {
    const t = await crearTenant();
    const pool = tolerateForcedTermination(
      new Pool({ connectionString: withDatabase(adminUrl, testDbName), max: 2 }),
    );
    const s1 = await pool.connect();
    const s2 = await pool.connect();
    try {
      await s1.query("begin");
      await s2.query("begin");
      await s1.query(INSERT_TURNO, turnoParams(t, { inicio: 0 }));
      let s2Settled = false;
      const s2Outcome = s2.query(INSERT_TURNO, turnoParams(t, { inicio: 15 })).then(
        () => "inserted",
        (e: { code?: string }) => e.code,
      );
      void s2Outcome.then(() => {
        s2Settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(s2Settled, "la segunda inserción espera el commit de la primera").toBe(false);
      await s1.query("commit");
      expect(await s2Outcome).toBe("23P01");
      await s2.query("rollback");
    } finally {
      s1.release();
      s2.release();
      await pool.end();
    }
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(1);
  });

  it("si la primera transacción hace rollback, la segunda se confirma", async () => {
    const t = await crearTenant();
    const pool = tolerateForcedTermination(
      new Pool({ connectionString: withDatabase(adminUrl, testDbName), max: 2 }),
    );
    const s1 = await pool.connect();
    const s2 = await pool.connect();
    try {
      await s1.query("begin");
      await s2.query("begin");
      await s1.query(INSERT_TURNO, turnoParams(t, { inicio: 0 }));
      const s2Insert = s2.query(INSERT_TURNO, turnoParams(t, { inicio: 15 }));
      await new Promise((resolve) => setTimeout(resolve, 200));
      await s1.query("rollback");
      await s2Insert;
      await s2.query("commit");
    } finally {
      s1.release();
      s2.release();
      await pool.end();
    }
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(1);
  });

  it("dos conexiones reservando a la vez el mismo horario: exactamente una gana", async () => {
    const t = await crearTenant();
    const pool = tolerateForcedTermination(
      new Pool({ connectionString: withDatabase(adminUrl, testDbName), max: 8 }),
    );
    try {
      for (let ronda = 0; ronda < 10; ronda++) {
        const inicio = ronda * 120;
        const resultados = await Promise.allSettled([
          pool.query(INSERT_TURNO, turnoParams(t, { inicio })),
          pool.query(INSERT_TURNO, turnoParams(t, { inicio: inicio + 15 })),
        ]);
        const ok = resultados.filter((r) => r.status === "fulfilled");
        const falla = resultados.filter((r) => r.status === "rejected");
        expect(ok, `ronda ${ronda}`).toHaveLength(1);
        expect(falla, `ronda ${ronda}`).toHaveLength(1);
        // Racing exclusion inserts either hit the constraint (23P01) or, when each
        // waits on the other's index entry, Postgres aborts one as a deadlock victim
        // (40P01). Both leave the loser unbooked; callers must handle both.
        const code = ((falla[0] as PromiseRejectedResult).reason as { code?: string }).code;
        expect(["23P01", "40P01"], `ronda ${ronda}`).toContain(code);
      }
    } finally {
      await pool.end();
    }
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(10);
  });
});

describe("franja_horaria", () => {
  const franja = (
    t: Tenant,
    profesionalId: string | null,
    dia: number,
    desde: string,
    hasta: string,
  ) =>
    adminDbPool.query(
      "insert into franja_horaria (negocio_id, profesional_id, dia_semana, desde, hasta) values ($1, $2, $3, $4, $5)",
      [t.negocioId, profesionalId, dia, desde, hasta],
    );

  it("admite franjas partidas y contiguas por día (S5)", async () => {
    const t = await crearTenant();
    await franja(t, t.profesionalId, 1, "10:00", "13:00");
    await franja(t, t.profesionalId, 1, "16:00", "20:00");
    await franja(t, t.profesionalId, 1, "13:00", "16:00"); // toca ambas
    await franja(t, t.profesionalId, 2, "10:00", "13:00"); // otro día
    await franja(t, t.profesional2Id, 1, "10:00", "13:00"); // otro profesional
    await franja(t, null, 1, "10:00", "13:00"); // horario del negocio
    expect(
      await q("select 1 from franja_horaria where negocio_id = $1", [t.negocioId]),
    ).toHaveLength(6);
  });

  it("rechaza franjas solapadas del mismo profesional y día (23P01)", async () => {
    const t = await crearTenant();
    await franja(t, t.profesionalId, 1, "10:00", "13:00");
    expect(await sqlstate(franja(t, t.profesionalId, 1, "12:59", "15:00"))).toBe("23P01");
    expect(await sqlstate(franja(t, t.profesionalId, 1, "09:00", "10:01"))).toBe("23P01");
    expect(await sqlstate(franja(t, t.profesionalId, 1, "11:00", "12:00"))).toBe("23P01");
    expect(
      await q("select 1 from franja_horaria where negocio_id = $1", [t.negocioId]),
    ).toHaveLength(1);
  });

  it("rechaza franjas solapadas del horario del negocio (profesional nulo)", async () => {
    const t = await crearTenant();
    await franja(t, null, 3, "10:00", "13:00");
    expect(await sqlstate(franja(t, null, 3, "12:00", "14:00"))).toBe("23P01");
  });

  it("CHECKs: día 0-6 y desde < hasta", async () => {
    const t = await crearTenant();
    expect(await sqlstate(franja(t, null, 7, "10:00", "12:00"))).toBe("23514");
    expect(await sqlstate(franja(t, null, -1, "10:00", "12:00"))).toBe("23514");
    expect(await sqlstate(franja(t, null, 1, "12:00", "12:00"))).toBe("23514");
    expect(await sqlstate(franja(t, null, 1, "13:00", "12:00"))).toBe("23514");
    await franja(t, null, 0, "10:00", "12:00");
    await franja(t, null, 6, "10:00", "12:00");
  });
});

describe("bloqueo", () => {
  it("exige fin > inicio", async () => {
    const t = await crearTenant();
    const bloqueo = (inicio: number, fin: number) =>
      adminDbPool.query(
        "insert into bloqueo (negocio_id, profesional_id, inicio, fin) values ($1, null, $2, $3)",
        [t.negocioId, at(inicio), at(fin)],
      );
    expect(await sqlstate(bloqueo(60, 60))).toBe("23514");
    expect(await sqlstate(bloqueo(60, 0))).toBe("23514");
    await bloqueo(0, 60);
  });
});

describe("config_turnos", () => {
  it("tiene los valores por defecto de S8/S9/S10 y es 1:1 con el negocio", async () => {
    const t = await crearTenant();
    await q("insert into config_turnos (negocio_id) values ($1)", [t.negocioId]);
    const [fila] = await q("select * from config_turnos where negocio_id = $1", [t.negocioId]);
    expect(fila).toMatchObject({
      zona_horaria: "America/Argentina/Buenos_Aires",
      anticipacion_min_minutos: 60,
      anticipacion_max_dias: 30,
      atiende_feriados: false,
      sena_tipo: "ninguna",
      sena_valor: null,
      sena_reembolsable_hasta_horas: 24,
    });
    expect(
      await sqlstate(
        adminDbPool.query("insert into config_turnos (negocio_id) values ($1)", [t.negocioId]),
      ),
    ).toBe("23505");
  });

  it.each([
    ["porcentaje 0", "'porcentaje', 0"],
    ["porcentaje 101", "'porcentaje', 101"],
    ["porcentaje sin valor", "'porcentaje', null"],
    ["fija 0", "'fija', 0"],
    ["fija negativa", "'fija', -5"],
    ["fija sin valor", "'fija', null"],
    ["ninguna con valor", "'ninguna', 10"],
    ["tipo inválido", "'regalo', 10"],
  ])("rechaza seña inválida: %s", async (_nombre, valores) => {
    const t = await crearTenant();
    const code = await sqlstate(
      adminDbPool.query(
        `insert into config_turnos (negocio_id, sena_tipo, sena_valor) values ($1, ${valores})`,
        [t.negocioId],
      ),
    );
    expect(["23514", "22P02"]).toContain(code);
    expect(
      await q("select 1 from config_turnos where negocio_id = $1", [t.negocioId]),
    ).toHaveLength(0);
  });

  it("acepta señas válidas", async () => {
    const t1 = await crearTenant();
    const t2 = await crearTenant();
    const t3 = await crearTenant();
    await q(
      "insert into config_turnos (negocio_id, sena_tipo, sena_valor) values ($1, 'porcentaje', 100)",
      [t1.negocioId],
    );
    await q(
      "insert into config_turnos (negocio_id, sena_tipo, sena_valor) values ($1, 'porcentaje', 1)",
      [t2.negocioId],
    );
    await q(
      "insert into config_turnos (negocio_id, sena_tipo, sena_valor) values ($1, 'fija', 3000)",
      [t3.negocioId],
    );
  });

  it.each([
    ["anticipacion_min_minutos", -1],
    ["anticipacion_max_dias", -1],
    ["sena_reembolsable_hasta_horas", -1],
  ])("rechaza %s negativa", async (columna, valor) => {
    const t = await crearTenant();
    expect(
      await sqlstate(
        adminDbPool.query(`insert into config_turnos (negocio_id, ${columna}) values ($1, $2)`, [
          t.negocioId,
          valor,
        ]),
      ),
    ).toBe("23514");
  });

  it("acepta ventanas en 0", async () => {
    const t = await crearTenant();
    await q(
      "insert into config_turnos (negocio_id, anticipacion_min_minutos, anticipacion_max_dias, sena_reembolsable_hasta_horas) values ($1, 0, 0, 0)",
      [t.negocioId],
    );
  });
});

describe("servicio", () => {
  const servicio = (t: Tenant, cols: string, vals: unknown[]) =>
    adminDbPool.query(
      `insert into servicio (negocio_id, nombre, ${cols}) values ($1, 'S', ${vals.map((_, i) => `$${i + 2}`).join(", ")})`,
      [t.negocioId, ...vals],
    );

  it("rechaza duración no positiva o que no es múltiplo de 5", async () => {
    const t = await crearTenant();
    for (const d of [0, -30, 7, 31]) {
      expect(await sqlstate(servicio(t, "duracion_min, precio", [d, 100])), `duración ${d}`).toBe(
        "23514",
      );
    }
    await servicio(t, "duracion_min, precio", [5, 100]);
    await servicio(t, "duracion_min, precio", [45, 0]);
  });

  it("rechaza precio y margen negativos", async () => {
    const t = await crearTenant();
    expect(await sqlstate(servicio(t, "duracion_min, precio", [30, -1]))).toBe("23514");
    expect(await sqlstate(servicio(t, "duracion_min, precio, margen_min", [30, 100, -1]))).toBe(
      "23514",
    );
    await servicio(t, "duracion_min, precio, margen_min", [30, 100, 10]);
  });

  it("margen 0, seña 'heredar' y activo por defecto", async () => {
    const t = await crearTenant();
    const [fila] = await q(
      "select margen_min, sena_tipo, sena_valor, activo from servicio where id = $1",
      [t.servicioId],
    );
    expect(fila).toEqual({ margen_min: 0, sena_tipo: "heredar", sena_valor: null, activo: true });
  });

  it.each([
    ["porcentaje 0", "'porcentaje', 0"],
    ["porcentaje 101", "'porcentaje', 101"],
    ["fija 0", "'fija', 0"],
    ["fija sin valor", "'fija', null"],
    ["heredar con valor", "'heredar', 5"],
    ["ninguna con valor", "'ninguna', 5"],
  ])("rechaza seña propia inválida: %s", async (_n, valores) => {
    const t = await crearTenant();
    const code = await sqlstate(
      adminDbPool.query(
        `insert into servicio (negocio_id, nombre, duracion_min, precio, sena_tipo, sena_valor) values ($1, 'S', 30, 100, ${valores})`,
        [t.negocioId],
      ),
    );
    expect(code).toBe("23514");
  });

  it("acepta señas propias válidas", async () => {
    const t = await crearTenant();
    for (const valores of [
      "'ninguna', null",
      "'fija', 2000",
      "'porcentaje', 50",
      "'heredar', null",
    ]) {
      await adminDbPool.query(
        `insert into servicio (negocio_id, nombre, duracion_min, precio, sena_tipo, sena_valor) values ($1, 'S', 30, 100, ${valores})`,
        [t.negocioId],
      );
    }
  });
});
