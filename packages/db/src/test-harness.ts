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

// ---------------------------------------------------------------------------
// Fase 6: siembra de agenda, clientes y turnos con SQL de administrador (los triggers de la base corren igual).
// ---------------------------------------------------------------------------

export interface Agenda {
  negocioId: string;
  servicioId: string;
  profesionalId: string;
}

/** Un servicio de 30 min (sin margen), un profesional que lo hace y la zona horaria por defecto. */
export async function sembrarAgenda(env: Entorno, t: Tenant): Promise<Agenda> {
  const servicioId = randomUUID();
  const profesionalId = randomUUID();
  await env.q(
    `insert into servicio (id, negocio_id, nombre, clave, duracion_min, precio, margen_min, sena_tipo)
     values ($1, $2, 'Corte', 'corte', 30, 7000, 0, 'heredar')`,
    [servicioId, t.negocioId],
  );
  await env.q(
    "insert into profesional (id, negocio_id, nombre, clave) values ($1, $2, 'Ana', 'ana')",
    [profesionalId, t.negocioId],
  );
  await env.q(
    "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
    [t.negocioId, profesionalId, servicioId],
  );
  return { negocioId: t.negocioId, servicioId, profesionalId };
}

export interface ClienteSembrado {
  clienteId: string;
  conversacionId: string;
  telefono: string;
}

export async function sembrarCliente(
  env: Entorno,
  t: Tenant,
  opciones: { nombre?: string; ultimoMensajeClienteAt?: Date } = {},
): Promise<ClienteSembrado> {
  const telefono = `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
  const clienteId = randomUUID();
  const conversacionId = randomUUID();
  await env.q("insert into cliente (id, negocio_id, telefono, nombre) values ($1, $2, $3, $4)", [
    clienteId,
    t.negocioId,
    telefono,
    opciones.nombre ?? "Cecilia",
  ]);
  await env.q(
    "insert into conversacion (id, negocio_id, cliente_id, ultimo_mensaje_cliente_at) values ($1, $2, $3, $4)",
    [conversacionId, t.negocioId, clienteId, opciones.ultimoMensajeClienteAt ?? null],
  );
  return { clienteId, conversacionId, telefono };
}

/** Inserta un turno de 30 min a partir de `inicio`; `pendiente_sena` lleva seña y `vence_at`. */
export async function sembrarTurno(
  env: Entorno,
  agenda: Agenda,
  opciones: {
    inicio: Date;
    estado?: "reservado" | "pendiente_sena" | "cancelado" | "completado" | "ausente";
    clienteId?: string | null;
    clienteNombre?: string;
    precio?: number;
    senaMonto?: number;
    /** `created_at` del turno (por defecto, ahora): inmutable después. */
    creadoAt?: Date;
    /** Solo con `estado: "cancelado"`: quién canceló y desde qué estado (Fase 6 · T4). */
    canceladoPor?: "cliente" | "negocio" | "reprogramacion";
    canceladoEstadoPrevio?: "reservado" | "pendiente_sena";
  },
): Promise<string> {
  const estado = opciones.estado ?? "reservado";
  const fin = new Date(opciones.inicio.getTime() + 30 * 60_000);
  const id = randomUUID();
  const sena = opciones.senaMonto ?? (estado === "pendiente_sena" ? 1000 : 0);
  await env.q(
    `insert into turno (id, negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin,
                        ocupado_hasta, precio, sena_monto, estado, vence_at, cancelado_at, cliente_id, created_at,
                        cancelado_por, cancelado_estado_previo)
     values ($1, $2, $3, $4, $5, '+5491155550000', $6, $7, $7, $8, $9, $10::text::turno_estado,
             case when $10::text = 'pendiente_sena' then $6::timestamptz + interval '30 minutes' end,
             case when $10::text = 'cancelado' then $6::timestamptz end, $11, coalesce($12::timestamptz, now()), $13, $14)`,
    [
      id,
      agenda.negocioId,
      agenda.profesionalId,
      agenda.servicioId,
      opciones.clienteNombre ?? "Cecilia",
      opciones.inicio,
      fin,
      opciones.precio ?? 7000,
      sena,
      estado,
      opciones.clienteId ?? null,
      opciones.creadoAt ?? null,
      opciones.canceladoPor ?? null,
      opciones.canceladoEstadoPrevio ?? null,
    ],
  );
  return id;
}

/** Otro profesional del mismo negocio que hace el mismo servicio (para sembrar turnos que se solapan). */
export async function sembrarOtroProfesional(env: Entorno, agenda: Agenda): Promise<Agenda> {
  const profesionalId = randomUUID();
  await env.q(
    "insert into profesional (id, negocio_id, nombre, clave) values ($1, $2, 'Beto', $3)",
    [profesionalId, agenda.negocioId, `beto-${profesionalId.slice(0, 8)}`],
  );
  await env.q(
    "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
    [agenda.negocioId, profesionalId, agenda.servicioId],
  );
  return { ...agenda, profesionalId };
}
