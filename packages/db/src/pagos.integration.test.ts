import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REEMBOLSO_INTENTOS_MAXIMO, TRANSICIONES_PAGO } from "@turnia/core";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import {
  cerrarWebhookEvento,
  confirmarPago,
  listarReembolsosPendientes,
  PagoError,
  registrarLinkDePago,
  registrarReembolso,
  registrarWebhookEvento,
  reintentarReembolsosFallidos,
  reservarConSena,
  traducirErrorPago,
  vencerPendientes,
} from "./pagos.js";
import {
  cancelarTurno,
  consultarDisponibilidad,
  HorarioOcupadoError,
  ReservaError,
  reprogramarTurno,
  reservarTurno,
} from "./reservas.js";
import * as schema from "./schema.js";
import { withTenant } from "./tenant.js";
import { tolerateForcedTermination } from "./test-utils.js";

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const sufijo = randomUUID().replace(/-/g, "").slice(0, 16);
const appRoleName = `turnia_test_login_${sufijo}`;
const workerRoleName = `turnia_test_worker_${sufijo}`;
const rolePassword = randomBytes(24).toString("hex");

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
let workerPool: Pool;
let appDb: Db;
let workerDb: Db;

async function q(text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const result = await adminDbPool.query(text, params);
  return result.rows;
}

async function rechazo(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

/** SQLSTATE of a rejected promise (drizzle wraps the pg error in `cause`). */
async function sqlstate(promise: Promise<unknown>): Promise<string | undefined> {
  const e = (await rechazo(promise)) as { code?: string; cause?: { code?: string } } | undefined;
  return e?.cause?.code ?? e?.code;
}

async function constraintOf(promise: Promise<unknown>): Promise<string | undefined> {
  const e = (await rechazo(promise)) as
    | { constraint?: string; cause?: { constraint?: string } }
    | undefined;
  return e?.cause?.constraint ?? e?.constraint;
}

async function codigoReserva(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await rechazo(promise);
  expect(error).toBeInstanceOf(ReservaError);
  return (error as ReservaError).codigo;
}

async function codigoPago(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await rechazo(promise);
  expect(error).toBeInstanceOf(PagoError);
  return (error as PagoError).codigo;
}

// Buenos Aires is UTC-3 all year (no DST). 2030-01-07 is a Monday.
const LUNES = "2030-01-07";
function local(fecha: string, hora: string): Date {
  return new Date(`${fecha}T${hora}:00-03:00`);
}
const AHORA = local("2030-01-06", "12:00");
const min = (d: Date, minutos: number) => new Date(d.getTime() + minutos * 60_000);
const iso = (d: unknown): string => (d as Date).toISOString();

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
  profesionalA: string;
  profesionalB: string;
  /** Corte: 30 min, $7000, seña global fija $3000. */
  corte: string;
  /** Peinado: 30 min, $5000, sin seña (propia 'ninguna'). */
  peinado: string;
}

const asOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const asStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });

async function crearTenant(): Promise<Tenant> {
  const owner = randomUUID();
  const staff = randomUUID();
  const negocioId = randomUUID();
  const [profesionalA, profesionalB] = [randomUUID(), randomUUID()].sort() as [string, string];
  const corte = randomUUID();
  const peinado = randomUUID();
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
            ($2, $3, 'Peinado', 30, 5000, 0, 'ninguna', null)`,
    [corte, peinado, negocioId],
  );
  for (const p of [profesionalA, profesionalB]) {
    for (const s of [corte, peinado]) {
      await q(
        "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
        [negocioId, p, s],
      );
    }
  }
  for (const dia of [1, 2, 3, 4, 5]) {
    await q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '10:00', '20:00')",
      [negocioId, dia],
    );
  }
  return { negocioId, owner, staff, profesionalA, profesionalB, corte, peinado };
}

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);

  const dbUrl = withDatabase(adminUrl, testDbName);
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
    new Pool({
      connectionString: withCredentials(dbUrl, appRoleName, rolePassword),
      max: 12,
    }),
  );
  workerPool = tolerateForcedTermination(
    new Pool({
      connectionString: withCredentials(dbUrl, workerRoleName, rolePassword),
      max: 12,
    }),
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

// ---------------------------------------------------------------------------
// Helpers de escenario
// ---------------------------------------------------------------------------

const CLIENTE = { nombre: "Cecilia", telefono: "+54 9 11 5555-0000" };

function conSena(
  t: Tenant,
  o: { profesionalId?: string; inicio?: Date; ahora?: Date; servicioId?: string } = {},
) {
  return reservarConSena(appDb, asStaff(t), {
    servicioId: o.servicioId ?? t.corte,
    profesionalId: o.profesionalId ?? t.profesionalA,
    inicio: o.inicio ?? local(LUNES, "10:00"),
    cliente: CLIENTE,
    ahora: o.ahora ?? AHORA,
  });
}

async function turnoDe(id: string) {
  return (await q("select * from turno where id = $1", [id]))[0] as Record<string, unknown>;
}
async function pagoDe(id: string) {
  return (await q("select * from pago where id = $1", [id]))[0] as Record<string, unknown>;
}

/** Sweeps every expired pendiente_sena (any negocio) in batches until the worker reports no more. */
async function barrer(ahora: Date): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const r = await vencerPendientes(workerDb, { ahora, limite: 1000 });
    if (!r.hayMas) return;
  }
}

let seq = 0;
const mpId = () => `mp${Date.now()}${++seq}`;

/** Books with seña and confirms the payment in time → reservado + pago aprobado. */
async function reservadoPagado(t: Tenant, inicio = local(LUNES, "10:00")) {
  const { turno, pago } = await conSena(t, { inicio });
  if (!pago) throw new Error("se esperaba un pago");
  const r = await confirmarPago(workerDb, {
    negocioId: t.negocioId,
    turnoId: turno.id,
    mpPaymentId: mpId(),
    monto: pago.monto,
    ahora: min(AHORA, 5),
  });
  expect(r.resultado).toBe("confirmado");
  return { turno, pago };
}

// ---------------------------------------------------------------------------
// reservarConSena: pendiente_sena ocupa el horario (S6)
// ---------------------------------------------------------------------------

describe("reservarConSena (S1, S6)", () => {
  it("crea el turno pendiente_sena con vence_at = ahora + 30 min y un pago pendiente por la seña", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    expect(turno).toMatchObject({ estado: "pendiente_sena", senaMonto: 3000, precio: 7000 });
    expect(iso(turno.venceAt)).toBe(min(AHORA, 30).toISOString());
    expect(pago).toMatchObject({
      negocioId: t.negocioId,
      turnoId: turno.id,
      proveedor: "mercadopago",
      monto: 3000,
      estado: "pendiente",
      mpPaymentId: null,
      preferenciaId: null,
      reembolsoId: null,
    });
    const filas = await q("select estado, vence_at from turno where id = $1", [turno.id]);
    expect(filas).toHaveLength(1);
  });

  it("el plazo es configurable por negocio (sena_plazo_pago_minutos) y nunca pasa del inicio del turno", async () => {
    const t = await crearTenant();
    await q(
      "update config_turnos set sena_plazo_pago_minutos = 120, anticipacion_min_minutos = 0 where negocio_id = $1",
      [t.negocioId],
    );
    const largo = await conSena(t);
    expect(iso(largo.turno.venceAt)).toBe(min(AHORA, 120).toISOString());
    // Reserva 20 min antes del inicio con plazo de 120: vence a la hora de inicio.
    const inicio = local(LUNES, "11:00");
    const justo = await conSena(t, { inicio, ahora: min(inicio, -20) });
    expect(iso(justo.turno.venceAt)).toBe(inicio.toISOString());
  });

  it("sena_plazo_pago_minutos: 30 por defecto, CHECK 5..1440", async () => {
    const t = await crearTenant();
    const [fila] = await q(
      "select sena_plazo_pago_minutos from config_turnos where negocio_id = $1",
      [t.negocioId],
    );
    expect(fila?.sena_plazo_pago_minutos).toBe(30);
    for (const ok of [5, 1440]) {
      await q("update config_turnos set sena_plazo_pago_minutos = $2 where negocio_id = $1", [
        t.negocioId,
        ok,
      ]);
    }
    for (const mal of [4, 1441, 0, -1]) {
      expect(
        await sqlstate(
          adminDbPool.query(
            "update config_turnos set sena_plazo_pago_minutos = $2 where negocio_id = $1",
            [t.negocioId, mal],
          ),
        ),
        String(mal),
      ).toBe("23514");
    }
  });

  it("sin seña (monto 0) se comporta igual que reservarTurno: reservado, sin vence_at y sin pago", async () => {
    const t = await crearTenant();
    const inicio = local(LUNES, "10:00");
    const r = await conSena(t, { servicioId: t.peinado, inicio });
    expect(r.pago).toBeNull();
    expect(r.turno).toMatchObject({ estado: "reservado", senaMonto: 0, venceAt: null });
    expect(await q("select 1 from pago where negocio_id = $1", [t.negocioId])).toHaveLength(0);
    // Mismo resultado que reservarTurno en otro horario (misma forma de fila).
    const plano = await reservarTurno(appDb, asStaff(t), {
      servicioId: t.peinado,
      profesionalId: t.profesionalA,
      inicio: local(LUNES, "11:00"),
      cliente: CLIENTE,
      ahora: AHORA,
    });
    expect(Object.keys(plano).sort()).toEqual(Object.keys(r.turno).sort());
    expect(plano).toMatchObject({ estado: "reservado", senaMonto: 0, venceAt: null });
  });

  it("un turno pendiente_sena OCUPA el horario: otra reserva recibe HorarioOcupadoError y la disponibilidad lo oculta", async () => {
    const t = await crearTenant();
    const { turno } = await conSena(t);
    const mismo = {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      inicio: local(LUNES, "10:00"),
      cliente: CLIENTE,
      ahora: AHORA,
    };
    const e1 = await rechazo(reservarTurno(appDb, asStaff(t), mismo));
    expect(e1).toBeInstanceOf(HorarioOcupadoError);
    const e2 = await rechazo(reservarConSena(appDb, asStaff(t), mismo));
    expect(e2).toBeInstanceOf(HorarioOcupadoError);
    const slots = await consultarDisponibilidad(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      desde: LUNES,
      hasta: LUNES,
      ahora: AHORA,
    });
    expect(slots.map((s) => iso(s.inicio))).not.toContain(local(LUNES, "10:00").toISOString());
    // "cualquiera" cae en el otro profesional.
    const otro = await conSena(t, { profesionalId: "cualquiera" as string });
    expect(otro.turno.profesionalId).toBe(t.profesionalB);
    expect(otro.turno.id).not.toBe(turno.id);
  });

  it("dos reservas concurrentes del mismo horario: exactamente una gana", async () => {
    const t = await crearTenant();
    const rs = await Promise.allSettled(Array.from({ length: 6 }, () => conSena(t)));
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of rs) {
      if (r.status === "rejected") expect(r.reason).toBeInstanceOf(HorarioOcupadoError);
    }
    expect(await q("select 1 from pago where negocio_id = $1", [t.negocioId])).toHaveLength(1);
  });

  it("servicio de otro negocio se ve inexistente y no crea nada", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    expect(await codigoReserva(conSena(a, { servicioId: b.corte }))).toBe("servicio_no_disponible");
    expect(await q("select 1 from turno where negocio_id = $1", [a.negocioId])).toHaveLength(0);
    expect(await q("select 1 from pago where negocio_id = $1", [a.negocioId])).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// vencerPendientes (S6)
// ---------------------------------------------------------------------------

describe("vencerPendientes (S6)", () => {
  it("vencido el plazo cancela el turno, rechaza el pago y el horario vuelve a estar libre", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    // Antes de vencer no pasa nada (vence_at - 1 ms).
    const antes = await vencerPendientes(workerDb, {
      ahora: new Date((turno.venceAt as Date).getTime() - 1),
      limite: 50,
    });
    expect(antes.vencidos.filter((v) => v.turnoId === turno.id)).toHaveLength(0);
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "pendiente_sena" });

    const ahora = turno.venceAt as Date; // exactamente vence_at: ya vencido
    const r = await vencerPendientes(workerDb, { ahora, limite: 50 });
    expect(r.vencidos).toContainEqual({ turnoId: turno.id, negocioId: t.negocioId });
    const fila = await turnoDe(turno.id);
    expect(fila).toMatchObject({ estado: "cancelado", vence_at: null });
    expect(iso(fila.cancelado_at)).toBe(ahora.toISOString());
    expect(await pagoDe((pago as { id: string }).id)).toMatchObject({ estado: "rechazado" });

    // El mismo horario ahora se puede reservar.
    const otro = await reservarTurno(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      inicio: local(LUNES, "10:00"),
      cliente: CLIENTE,
      ahora: min(ahora, 1),
    });
    expect(otro.estado).toBe("reservado");
  });

  it("procesa por lotes (limite) y hayMas avisa que falta", async () => {
    const t = await crearTenant();
    for (const hora of ["10:00", "10:30", "11:00"]) {
      await conSena(t, { inicio: local(LUNES, hora) });
    }
    const ahora = min(AHORA, 60);
    let propios = 0;
    let huboLoteLleno = false;
    for (let i = 0; i < 100; i++) {
      const r = await vencerPendientes(workerDb, { ahora, limite: 2 });
      expect(r.vencidos.length).toBeLessThanOrEqual(2);
      huboLoteLleno ||= r.hayMas;
      propios += r.vencidos.filter((v) => v.negocioId === t.negocioId).length;
      if (!r.hayMas) break;
    }
    expect(propios).toBe(3);
    expect(huboLoteLleno).toBe(true);
    const estados = await q("select estado from turno where negocio_id = $1", [t.negocioId]);
    expect(estados.every((e) => e.estado === "cancelado")).toBe(true);
  });

  it("no toca turnos reservados ni los pendientes todavía vigentes", async () => {
    const t = await crearTenant();
    const pagado = await reservadoPagado(t, local(LUNES, "10:00"));
    const vigente = await conSena(t, { inicio: local(LUNES, "11:00") });
    await vencerPendientes(workerDb, { ahora: min(AHORA, 10), limite: 1000 });
    expect(await turnoDe(pagado.turno.id)).toMatchObject({ estado: "reservado" });
    expect(await turnoDe(vigente.turno.id)).toMatchObject({ estado: "pendiente_sena" });
  });

  it("corridas concurrentes no se pisan: cada turno se vence una sola vez (SKIP LOCKED)", async () => {
    const t = await crearTenant();
    for (const hora of ["10:00", "10:30", "11:00", "11:30", "12:00", "12:30"]) {
      await conSena(t, { inicio: local(LUNES, hora) });
    }
    const ahora = min(AHORA, 60);
    const rs = await Promise.all(
      Array.from({ length: 4 }, () => vencerPendientes(workerDb, { ahora, limite: 2 })),
    );
    const ids = rs.flatMap((r) =>
      r.vencidos.filter((v) => v.negocioId === t.negocioId).map((v) => v.turnoId),
    );
    expect(new Set(ids).size).toBe(ids.length);
    // Lo que alguna corrida salteó (lock ajeno) lo recoge otra pasada.
    await barrer(ahora);
    const pend = await q(
      "select 1 from turno where negocio_id = $1 and estado = 'pendiente_sena'",
      [t.negocioId],
    );
    expect(pend).toHaveLength(0);
  });

  it("valida la entrada con errores de dominio", async () => {
    expect(await codigoPago(vencerPendientes(workerDb, { ahora: AHORA, limite: 0 }))).toBe(
      "datos_invalidos",
    );
    expect(await codigoPago(vencerPendientes(workerDb, { ahora: new Date("x"), limite: 10 }))).toBe(
      "datos_invalidos",
    );
  });
});

// ---------------------------------------------------------------------------
// confirmarPago (S1, S3, S6)
// ---------------------------------------------------------------------------

describe("confirmarPago (S1, S6)", () => {
  it("antes de vencer: pago aprobado y turno reservado (sin vence_at)", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const ahora = min(AHORA, 10);
    const id = mpId();
    const r = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: id,
      monto: 3000,
      ahora,
    });
    expect(r.resultado).toBe("confirmado");
    expect(r.turno).toMatchObject({ estado: "reservado", venceAt: null });
    expect(r.pago).toMatchObject({ estado: "aprobado", mpPaymentId: id });
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "reservado", vence_at: null });
    const fila = await pagoDe((pago as { id: string }).id);
    expect(fila).toMatchObject({ estado: "aprobado", mp_payment_id: id });
    expect(iso(fila.aprobado_at)).toBe(ahora.toISOString());
    // El horario sigue ocupado.
    const e = await rechazo(
      reservarTurno(appDb, asStaff(t), {
        servicioId: t.corte,
        profesionalId: t.profesionalA,
        inicio: local(LUNES, "10:00"),
        cliente: CLIENTE,
        ahora: AHORA,
      }),
    );
    expect(e).toBeInstanceOf(HorarioOcupadoError);
  });

  it("también se puede confirmar por preferenciaId (registrada por el worker con registrarLinkDePago)", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    const pref = `pref-${randomUUID().slice(0, 8)}`;
    const conPref = await registrarLinkDePago(workerDb, {
      pagoId,
      preferenciaId: pref,
      link: "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=x",
      ahora: min(AHORA, 1),
    });
    expect(conPref.preferenciaId).toBe(pref);
    // Repetir la misma preferencia es un no-op; otra distinta se rechaza.
    expect(
      (
        await registrarLinkDePago(workerDb, {
          pagoId,
          preferenciaId: pref,
          link: "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=x",
          ahora: AHORA,
        })
      ).id,
    ).toBe(pagoId);
    expect(
      await codigoPago(
        registrarLinkDePago(workerDb, {
          pagoId,
          preferenciaId: "otra",
          link: "https://otro.example/pagar",
          ahora: AHORA,
        }),
      ),
    ).toBe("preferencia_ya_registrada");
    const r = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      preferenciaId: pref,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: min(AHORA, 5),
    });
    expect(r.resultado).toBe("confirmado");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "reservado" });
  });

  it("después de vencer (turno todavía pendiente_sena): pago a reembolso_pendiente y el horario queda libre", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const tarde = min(AHORA, 31);
    const r = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: tarde,
    });
    expect(r.resultado).toBe("tardio");
    expect(r.turno.estado).toBe("cancelado");
    const fila = await pagoDe((pago as { id: string }).id);
    expect(fila).toMatchObject({ estado: "reembolso_pendiente", reembolso_motivo: "pago_tardio" });
    expect(iso(fila.reembolso_solicitado_at)).toBe(tarde.toISOString());
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "cancelado", vence_at: null });
    // El slot está libre: se reserva de nuevo.
    const otro = await reservarTurno(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      inicio: local(LUNES, "10:00"),
      cliente: CLIENTE,
      ahora: tarde,
    });
    expect(otro.estado).toBe("reservado");
  });

  it("exactamente en vence_at ya está vencido", async () => {
    const t = await crearTenant();
    const { turno } = await conSena(t);
    const r = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: turno.venceAt as Date,
    });
    expect(r.resultado).toBe("tardio");
  });

  it("después de que vencerPendientes ya liberó el turno: pago tardío → reembolso_pendiente y el slot sigue libre", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    await vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 1000 });
    expect(await pagoDe(pagoId)).toMatchObject({ estado: "rechazado" });
    const r = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: min(AHORA, 40),
    });
    expect(r.resultado).toBe("tardio");
    expect(await pagoDe(pagoId)).toMatchObject({
      estado: "reembolso_pendiente",
      reembolso_motivo: "pago_tardio",
    });
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "cancelado" });
    const libres = await consultarDisponibilidad(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      desde: LUNES,
      hasta: LUNES,
      ahora: min(AHORA, 40),
    });
    expect(libres.map((s) => iso(s.inicio))).toContain(local(LUNES, "10:00").toISOString());
  });

  it("webhook duplicado: un solo efecto; repetir no cambia nada (ya_procesado)", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    const id = mpId();
    const entrada = {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: id,
      monto: 3000,
    };
    const primera = await confirmarPago(workerDb, { ...entrada, ahora: min(AHORA, 5) });
    expect(primera.resultado).toBe("confirmado");
    const despues = await pagoDe(pagoId);
    const turnoDespues = await turnoDe(turno.id);
    // Repetido, incluso mucho después (cuando ya habría vencido): sin efecto.
    for (const m of [6, 100, 5000]) {
      const r = await confirmarPago(workerDb, { ...entrada, ahora: min(AHORA, m) });
      expect(r.resultado).toBe("ya_procesado");
    }
    expect(await pagoDe(pagoId)).toEqual(despues);
    expect(await turnoDe(turno.id)).toEqual(turnoDespues);
  });

  it("entregas duplicadas en paralelo: una confirma y el resto es ya_procesado", async () => {
    const t = await crearTenant();
    const { turno } = await conSena(t);
    const id = mpId();
    const rs = await Promise.all(
      Array.from({ length: 6 }, () =>
        confirmarPago(workerDb, {
          negocioId: t.negocioId,
          turnoId: turno.id,
          mpPaymentId: id,
          monto: 3000,
          ahora: min(AHORA, 5),
        }),
      ),
    );
    const cuenta = (x: string) => rs.filter((r) => r.resultado === x).length;
    expect(cuenta("confirmado")).toBe(1);
    expect(cuenta("ya_procesado")).toBe(5);
    expect(
      await q("select 1 from pago where turno_id = $1 and estado = 'aprobado'", [turno.id]),
    ).toHaveLength(1);
  });

  it("monto distinto a la seña (monto_invalido): se guarda para reembolso automático y el turno sigue pendiente_sena", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    const id = mpId();
    const mal = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: id,
      monto: 2999,
      ahora: min(AHORA, 5),
    });
    expect(mal.resultado).toBe("monto_invalido");
    expect(mal.pago).toMatchObject({
      estado: "reembolso_pendiente",
      mpPaymentId: id,
      monto: 2999,
      reembolsoMotivo: "monto_distinto",
    });
    expect(mal.pago.id).not.toBe(pagoId);
    expect(mal.turno).toMatchObject({ id: turno.id, estado: "pendiente_sena" });
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "pendiente_sena" });
    // El pago original sigue esperando la seña correcta.
    expect(await pagoDe(pagoId)).toMatchObject({
      estado: "pendiente",
      mp_payment_id: null,
      ultimo_error: null,
    });
    expect(
      (await listarReembolsosPendientes(workerDb, { limite: 1000 })).map((p) => p.id),
    ).toContain(mal.pago.id);
    // Repetir el mismo webhook no crea otra fila ni cambia nada.
    const antes = await q("select * from pago where turno_id = $1 order by id", [turno.id]);
    const otra = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: id,
      monto: 2999,
      ahora: min(AHORA, 6),
    });
    expect(otra.resultado).toBe("ya_procesado");
    expect(await q("select * from pago where turno_id = $1 order by id", [turno.id])).toEqual(
      antes,
    );
    // Un pago correcto después sí confirma el turno.
    const bien = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: min(AHORA, 7),
    });
    expect(bien.resultado).toBe("confirmado");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "reservado" });
    expect(await pagoDe(pagoId)).toMatchObject({ estado: "aprobado" });
  });

  it("un pago con monto distinto llegado después del plazo también queda para reembolso (monto_distinto)", async () => {
    const t = await crearTenant();
    const { turno } = await conSena(t);
    await vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 1000 });
    const r = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 100,
      ahora: min(AHORA, 40),
    });
    expect(r.resultado).toBe("monto_invalido");
    expect(r.pago).toMatchObject({
      estado: "reembolso_pendiente",
      reembolsoMotivo: "monto_distinto",
    });
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "cancelado" });
  });

  it("segundo pago distinto sobre el mismo turno (pago_distinto): se guarda y se reembolsa solo (pago_duplicado), idempotente", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    const primero = mpId();
    await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: primero,
      monto: 3000,
      ahora: min(AHORA, 6),
    });
    const antes = await pagoDe(pagoId);
    const turnoAntes = await turnoDe(turno.id);
    const segundo = mpId();
    const entrada = {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: segundo,
      monto: 3000,
    };
    const otro = await confirmarPago(workerDb, { ...entrada, ahora: min(AHORA, 7) });
    expect(otro.resultado).toBe("pago_distinto");
    expect(otro.pago).toMatchObject({
      estado: "reembolso_pendiente",
      mpPaymentId: segundo,
      monto: 3000,
      reembolsoMotivo: "pago_duplicado",
      turnoId: turno.id,
      negocioId: t.negocioId,
    });
    expect(otro.pago.id).not.toBe(pagoId);
    // El primer pago y el turno no se tocan.
    expect(await pagoDe(pagoId)).toEqual(antes);
    expect(await turnoDe(turno.id)).toEqual(turnoAntes);
    expect(
      (await listarReembolsosPendientes(workerDb, { limite: 1000 })).map((p) => p.id),
    ).toContain(otro.pago.id);
    // Idempotente por mp_payment_id: repetir no crea otra fila.
    for (let i = 0; i < 3; i++) {
      const r = await confirmarPago(workerDb, { ...entrada, ahora: min(AHORA, 8 + i) });
      expect(r.resultado).toBe("ya_procesado");
      expect(r.pago.id).toBe(otro.pago.id);
    }
    expect(await q("select 1 from pago where turno_id = $1", [turno.id])).toHaveLength(2);
    // Y el reembolso sigue el circuito normal.
    await registrarReembolso(workerDb, {
      pagoId: otro.pago.id,
      resultado: { estado: "reembolsado", reembolsoId: "rf-dup" },
      ahora: min(AHORA, 20),
    });
    expect(await pagoDe(otro.pago.id)).toMatchObject({ estado: "reembolsado" });
  });

  it("segundo pago sobre un turno cuyo primer pago ya era tardío (reembolso en curso): otra fila pago_duplicado", async () => {
    const t = await crearTenant();
    const { turno } = await conSena(t);
    await vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 1000 });
    const a = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: min(AHORA, 40),
    });
    expect(a.resultado).toBe("tardio");
    const b = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: min(AHORA, 41),
    });
    expect(b.resultado).toBe("pago_distinto");
    expect(b.pago).toMatchObject({
      estado: "reembolso_pendiente",
      reembolsoMotivo: "pago_duplicado",
    });
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "cancelado" });
  });

  it("dos pagos distintos a la vez sobre el mismo turno, 5 veces: uno confirma y el otro queda como pago_duplicado", async () => {
    for (let i = 0; i < 5; i++) {
      const t = await crearTenant();
      const { turno } = await conSena(t);
      const ids = [mpId(), mpId()];
      const rs = await Promise.all(
        ids.map((mpPaymentId) =>
          confirmarPago(workerDb, {
            negocioId: t.negocioId,
            turnoId: turno.id,
            mpPaymentId,
            monto: 3000,
            ahora: min(AHORA, 5),
          }),
        ),
      );
      expect(rs.map((r) => r.resultado).sort()).toEqual(["confirmado", "pago_distinto"]);
      const filas = await q("select estado, reembolso_motivo from pago where turno_id = $1", [
        turno.id,
      ]);
      expect(filas.map((f) => f.estado).sort()).toEqual(["aprobado", "reembolso_pendiente"]);
      expect(await turnoDe(turno.id)).toMatchObject({ estado: "reservado" });
    }
  });

  it("el mismo pago repetido en paralelo con un segundo pago: una sola fila por mp_payment_id", async () => {
    const t = await crearTenant();
    const { turno } = await conSena(t);
    await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: min(AHORA, 5),
    });
    const dup = mpId();
    const rs = await Promise.all(
      Array.from({ length: 6 }, () =>
        confirmarPago(workerDb, {
          negocioId: t.negocioId,
          turnoId: turno.id,
          mpPaymentId: dup,
          monto: 3000,
          ahora: min(AHORA, 6),
        }),
      ),
    );
    expect(rs.filter((r) => r.resultado === "pago_distinto")).toHaveLength(1);
    expect(rs.filter((r) => r.resultado === "ya_procesado")).toHaveLength(5);
    expect(await q("select 1 from pago where mp_payment_id = $1", [dup])).toHaveLength(1);
  });

  it("solo un pago vigente (pendiente/aprobado) por turno: índice parcial, SQL directo → 23505", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    const insertar = () =>
      adminDbPool.query("insert into pago (negocio_id, turno_id, monto) values ($1, $2, 3000)", [
        t.negocioId,
        turno.id,
      ]);
    expect(await constraintOf(insertar())).toBe("pago_turno_vigente_unique");
    // Rechazado ya no es vigente: el turno puede volver a tener un pago pendiente.
    await adminDbPool.query("update pago set estado = 'rechazado' where id = $1", [pagoId]);
    await insertar();
    expect(await q("select 1 from pago where turno_id = $1", [turno.id])).toHaveLength(2);
  });

  it("un mp_payment_id ya usado por otro pago → mp_payment_id_en_uso sin cambios ni filtrar SQL", async () => {
    const t = await crearTenant();
    const a = await conSena(t, { inicio: local(LUNES, "10:00") });
    const b = await conSena(t, { inicio: local(LUNES, "11:00") });
    const id = mpId();
    await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: a.turno.id,
      mpPaymentId: id,
      monto: 3000,
      ahora: min(AHORA, 5),
    });
    const error = await rechazo(
      confirmarPago(workerDb, {
        negocioId: t.negocioId,
        turnoId: b.turno.id,
        mpPaymentId: id,
        monto: 3000,
        ahora: min(AHORA, 5),
      }),
    );
    expect(error).toBeInstanceOf(PagoError);
    expect((error as PagoError).codigo).toBe("mp_payment_id_en_uso");
    expect((error as PagoError).message).not.toMatch(/insert|update|params|select|pago_/i);
    expect((error as PagoError).cause).toBeUndefined();
    expect(await turnoDe(b.turno.id)).toMatchObject({ estado: "pendiente_sena" });
    expect(await pagoDe((b.pago as { id: string }).id)).toMatchObject({ estado: "pendiente" });
  });

  it("negocio equivocado o pago inexistente → pago_no_encontrado (aislamiento entre negocios)", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const { turno } = await conSena(a);
    expect(
      await codigoPago(
        confirmarPago(workerDb, {
          negocioId: b.negocioId,
          turnoId: turno.id,
          mpPaymentId: mpId(),
          monto: 3000,
          ahora: min(AHORA, 5),
        }),
      ),
    ).toBe("pago_no_encontrado");
    expect(
      await codigoPago(
        confirmarPago(workerDb, {
          negocioId: a.negocioId,
          preferenciaId: "no-existe",
          mpPaymentId: mpId(),
          monto: 3000,
          ahora: min(AHORA, 5),
        }),
      ),
    ).toBe("pago_no_encontrado");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "pendiente_sena" });
  });

  it("valida la entrada: ids, monto, instante y exactamente uno de turnoId/preferenciaId", async () => {
    const t = await crearTenant();
    const base = { negocioId: t.negocioId, mpPaymentId: mpId(), monto: 3000, ahora: AHORA };
    const malos: Record<string, unknown>[] = [
      { ...base, turnoId: "no-uuid" },
      { ...base, turnoId: randomUUID(), mpPaymentId: "con espacios; drop table" },
      { ...base, turnoId: randomUUID(), monto: 0 },
      { ...base, turnoId: randomUUID(), monto: 10.5 },
      { ...base, turnoId: randomUUID(), ahora: "ayer" },
      { ...base },
      { ...base, turnoId: randomUUID(), preferenciaId: "pref" },
      { ...base, negocioId: "x", turnoId: randomUUID() },
    ];
    for (const m of malos) {
      expect(await codigoPago(confirmarPago(workerDb, m as never)), JSON.stringify(m)).toBe(
        "datos_invalidos",
      );
    }
  });

  it("confirmar un turno ya cancelado por el negocio antes de pagar → reembolso_pendiente", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const c = await cancelarTurno(appDb, asStaff(t), {
      turnoId: turno.id,
      ahora: min(AHORA, 2),
      quienCancela: "negocio",
    });
    expect(c.turno.estado).toBe("cancelado");
    expect(c.pago).toMatchObject({ estado: "rechazado" });
    const r = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: min(AHORA, 3),
    });
    expect(r.resultado).toBe("tardio");
    expect(await pagoDe((pago as { id: string }).id)).toMatchObject({
      estado: "reembolso_pendiente",
      reembolso_motivo: "pago_tardio",
    });
  });
});

// ---------------------------------------------------------------------------
// Carreras: confirmar vs vencer vs cancelar (Risk 4)
// ---------------------------------------------------------------------------

describe("carreras confirmarPago / vencerPendientes / cancelarTurno", () => {
  async function estadoFinal(turnoId: string, pagoId: string) {
    const [turno, pago] = await Promise.all([turnoDe(turnoId), pagoDe(pagoId)]);
    return { turno: turno.estado, pago: pago.estado, venceAt: turno.vence_at };
  }

  it("confirmar (en plazo) + vencer (ya vencido) a la vez, 10 veces: estado final consistente", async () => {
    const t = await crearTenant();
    const finales = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const inicio = local(LUNES, `${String(10 + (i % 10)).padStart(2, "0")}:00`);
      const profesionalId = i < 10 ? t.profesionalA : t.profesionalB;
      const { turno, pago } = await conSena(t, { inicio, profesionalId });
      const pagoId = (pago as { id: string }).id;
      const [c, v] = await Promise.allSettled([
        confirmarPago(workerDb, {
          negocioId: t.negocioId,
          turnoId: turno.id,
          mpPaymentId: mpId(),
          monto: 3000,
          ahora: min(AHORA, 29),
        }),
        vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 1000 }),
      ]);
      expect(c.status, `confirmar #${i}`).toBe("fulfilled");
      expect(v.status, `vencer #${i}`).toBe("fulfilled");
      // Si vencer ya había cancelado, otra pasada no cambia nada.
      await vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 1000 });
      const f = await estadoFinal(turno.id, pagoId);
      finales.add(`${f.turno}/${f.pago}`);
      // Solo dos finales coherentes: pagado y reservado, o cancelado con la plata a devolver.
      expect(["reservado/aprobado", "cancelado/reembolso_pendiente"], `#${i}`).toContain(
        `${f.turno}/${f.pago}`,
      );
      expect(f.venceAt).toBeNull();
    }
    expect([...finales].length).toBeGreaterThan(0);
  });

  it("confirmar y vencer ambos tarde, 10 veces: siempre cancelado + reembolso_pendiente y el slot libre", async () => {
    const t = await crearTenant();
    for (let i = 0; i < 10; i++) {
      const inicio = local(LUNES, `${String(10 + i).padStart(2, "0")}:00`);
      const { turno, pago } = await conSena(t, { inicio });
      const pagoId = (pago as { id: string }).id;
      const rs = await Promise.allSettled([
        confirmarPago(workerDb, {
          negocioId: t.negocioId,
          turnoId: turno.id,
          mpPaymentId: mpId(),
          monto: 3000,
          ahora: min(AHORA, 45),
        }),
        vencerPendientes(workerDb, { ahora: min(AHORA, 45), limite: 1000 }),
        vencerPendientes(workerDb, { ahora: min(AHORA, 45), limite: 1000 }),
      ]);
      for (const r of rs) expect(r.status).toBe("fulfilled");
      await vencerPendientes(workerDb, { ahora: min(AHORA, 45), limite: 1000 });
      const f = await estadoFinal(turno.id, pagoId);
      expect(`${f.turno}/${f.pago}`, `#${i}`).toBe("cancelado/reembolso_pendiente");
    }
  });

  it("confirmar vs cancelar por el negocio, 10 veces: nunca queda un pago aprobado sobre un turno cancelado", async () => {
    const t = await crearTenant();
    for (let i = 0; i < 10; i++) {
      const inicio = local(LUNES, `${String(10 + i).padStart(2, "0")}:00`);
      const { turno, pago } = await conSena(t, { inicio });
      const pagoId = (pago as { id: string }).id;
      const rs = await Promise.allSettled([
        confirmarPago(workerDb, {
          negocioId: t.negocioId,
          turnoId: turno.id,
          mpPaymentId: mpId(),
          monto: 3000,
          ahora: min(AHORA, 5),
        }),
        cancelarTurno(appDb, asStaff(t), {
          turnoId: turno.id,
          ahora: min(AHORA, 6),
          quienCancela: "negocio",
        }),
      ]);
      expect(rs[0].status).toBe("fulfilled");
      // Si cancelar llegó primero termina cancelado; si confirmar llegó primero termina cancelado
      // con el pago a devolver (negocio siempre devuelve). Nunca "cancelado/aprobado".
      const f = await estadoFinal(turno.id, pagoId);
      expect(["cancelado/reembolso_pendiente"], `#${i}`).toContain(`${f.turno}/${f.pago}`);
    }
  });
});

// ---------------------------------------------------------------------------
// cancelarTurno y reembolsos (S7, S8)
// ---------------------------------------------------------------------------

describe("cancelarTurno con pago aprobado (S7, S8)", () => {
  it("cancela el negocio: reembolso_pendiente SIEMPRE, aun fuera de plazo (a 10 minutos del turno)", async () => {
    const t = await crearTenant();
    const { turno, pago } = await reservadoPagado(t);
    const r = await cancelarTurno(appDb, asOwner(t), {
      turnoId: turno.id,
      ahora: local(LUNES, "09:50"),
      quienCancela: "negocio",
    });
    expect(r.reembolsable).toBe(true);
    expect(r.reembolso).toBe(3000);
    expect(r.pago).toMatchObject({
      id: (pago as { id: string }).id,
      estado: "reembolso_pendiente",
    });
    expect(await pagoDe((pago as { id: string }).id)).toMatchObject({
      estado: "reembolso_pendiente",
      reembolso_motivo: "cancelado_negocio",
    });
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "cancelado" });
  });

  it("cancela el cliente dentro de la ventana reembolsable: reembolso_pendiente", async () => {
    const t = await crearTenant();
    const { turno, pago } = await reservadoPagado(t);
    const r = await cancelarTurno(appDb, asStaff(t), {
      turnoId: turno.id,
      ahora: local("2030-01-06", "10:00"), // 24 h antes: justo en la ventana
      quienCancela: "cliente",
    });
    expect(r.reembolsable).toBe(true);
    expect(r.reembolso).toBe(3000);
    expect(await pagoDe((pago as { id: string }).id)).toMatchObject({
      estado: "reembolso_pendiente",
      reembolso_motivo: "cancelado_cliente",
    });
  });

  it("cancela el cliente fuera de la ventana: la seña queda aprobada (no se reembolsa)", async () => {
    const t = await crearTenant();
    const { turno, pago } = await reservadoPagado(t);
    const r = await cancelarTurno(appDb, asStaff(t), {
      turnoId: turno.id,
      ahora: local("2030-01-06", "10:01"), // 23 h 59 min antes
      quienCancela: "cliente",
    });
    expect(r.reembolsable).toBe(false);
    expect(r.reembolso).toBe(0);
    expect(r.pago).toMatchObject({ estado: "aprobado" });
    expect(await pagoDe((pago as { id: string }).id)).toMatchObject({
      estado: "aprobado",
      reembolso_motivo: null,
    });
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "cancelado" });
  });

  it("sin quienCancela el default es cliente (compatibilidad); un valor inválido es datos_invalidos sin cambios", async () => {
    const t = await crearTenant();
    const { turno, pago } = await reservadoPagado(t);
    expect(
      await codigoReserva(
        cancelarTurno(appDb, asStaff(t), {
          turnoId: turno.id,
          ahora: local(LUNES, "09:50"),
          quienCancela: "dueño" as never,
        }),
      ),
    ).toBe("datos_invalidos");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "reservado" });
    const r = await cancelarTurno(appDb, asStaff(t), {
      turnoId: turno.id,
      ahora: local(LUNES, "09:50"),
    });
    expect(r.reembolsable).toBe(false);
    expect(await pagoDe((pago as { id: string }).id)).toMatchObject({ estado: "aprobado" });
  });

  it("cancelar un turno pendiente_sena libera el horario y rechaza el pago (nada que reembolsar)", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    const r = await cancelarTurno(appDb, asStaff(t), { turnoId: turno.id, ahora: min(AHORA, 3) });
    expect(r.turno).toMatchObject({ estado: "cancelado", venceAt: null });
    expect(r.reembolsable).toBe(false);
    expect(r.reembolso).toBe(0);
    expect(await pagoDe((pago as { id: string }).id)).toMatchObject({ estado: "rechazado" });
    const otro = await conSena(t);
    expect(otro.turno.estado).toBe("pendiente_sena");
  });

  it("reprogramar un turno pendiente_sena no está permitido (turno_no_cancelable) y no cambia nada", async () => {
    const t = await crearTenant();
    const { turno, pago } = await conSena(t);
    expect(
      await codigoReserva(
        reprogramarTurno(appDb, asStaff(t), {
          turnoId: turno.id,
          nuevoInicio: local(LUNES, "12:00"),
          ahora: AHORA,
        }),
      ),
    ).toBe("turno_no_cancelable");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "pendiente_sena" });
    expect(await pagoDe((pago as { id: string }).id)).toMatchObject({ estado: "pendiente" });
  });

  it("reprogramar un turno pagado traslada el pago al turno nuevo, que luego se puede reembolsar", async () => {
    const t = await crearTenant();
    const { turno, pago } = await reservadoPagado(t);
    const pagoId = (pago as { id: string }).id;
    const r = await reprogramarTurno(appDb, asStaff(t), {
      turnoId: turno.id,
      nuevoInicio: local(LUNES, "12:00"),
      ahora: min(AHORA, 10),
    });
    expect(await pagoDe(pagoId)).toMatchObject({ turno_id: r.nuevo.id, estado: "aprobado" });
    const c = await cancelarTurno(appDb, asOwner(t), {
      turnoId: r.nuevo.id,
      ahora: local(LUNES, "11:55"),
      quienCancela: "negocio",
    });
    expect(c.pago).toMatchObject({ id: pagoId, estado: "reembolso_pendiente" });
  });

  it("cancelar un turno sin pago (reserva clásica) funciona igual que antes", async () => {
    const t = await crearTenant();
    const turno = await reservarTurno(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      inicio: local(LUNES, "10:00"),
      cliente: CLIENTE,
      ahora: AHORA,
    });
    const r = await cancelarTurno(appDb, asStaff(t), {
      turnoId: turno.id,
      ahora: local("2030-01-06", "09:00"),
      quienCancela: "negocio",
    });
    expect(r.pago).toBeNull();
    expect(r.reembolsable).toBe(true);
    expect(r.reembolso).toBe(3000);
  });
});

describe("registrarReembolso / listarReembolsosPendientes (S7)", () => {
  async function conReembolsoPendiente(t: Tenant, hora = "10:00", cancelaA = "08:00") {
    const { turno, pago } = await reservadoPagado(t, local(LUNES, hora));
    await cancelarTurno(appDb, asOwner(t), {
      turnoId: turno.id,
      ahora: local(LUNES, cancelaA),
      quienCancela: "negocio",
    });
    return (pago as { id: string }).id;
  }

  it("lista los reembolsos pendientes, el más viejo primero", async () => {
    const t = await crearTenant();
    const id1 = await conReembolsoPendiente(t, "10:00", "07:00");
    const id2 = await conReembolsoPendiente(t, "11:00", "07:30");
    const lista = await listarReembolsosPendientes(workerDb, { limite: 500 });
    const propios = lista.filter((p) => p.negocioId === t.negocioId).map((p) => p.id);
    expect(propios).toEqual([id1, id2]);
    await expect(codigoPago(listarReembolsosPendientes(workerDb, { limite: 0 }))).resolves.toBe(
      "datos_invalidos",
    );
  });

  it("pendiente → reembolsado guarda reembolso_id y es idempotente", async () => {
    const t = await crearTenant();
    const pagoId = await conReembolsoPendiente(t);
    const ahora = local(LUNES, "09:00");
    const r1 = await registrarReembolso(workerDb, {
      pagoId,
      resultado: { estado: "reembolsado", reembolsoId: "rf-1" },
      ahora,
    });
    expect(r1.cambio).toBe(true);
    expect(r1.pago).toMatchObject({ estado: "reembolsado", reembolsoId: "rf-1" });
    const fila = await pagoDe(pagoId);
    expect(iso(fila.reembolsado_at)).toBe(ahora.toISOString());
    const r2 = await registrarReembolso(workerDb, {
      pagoId,
      resultado: { estado: "reembolsado", reembolsoId: "rf-otro" },
      ahora: local(LUNES, "09:30"),
    });
    expect(r2.cambio).toBe(false);
    expect(await pagoDe(pagoId)).toEqual(fila);
  });

  it("reembolso_rechazos cuenta solo los rechazos definitivos de MP (para rotar la clave de idempotencia) y nunca supera a los intentos", async () => {
    const t = await crearTenant();
    const pagoId = await conReembolsoPendiente(t);
    const ahora = local(LUNES, "09:00");
    const fallar = (definitivo: boolean | undefined) =>
      registrarReembolso(workerDb, {
        pagoId,
        resultado: {
          estado: "reembolso_fallido",
          error: definitivo ? "mp_rechazado" : "mp_red",
          ...(definitivo === undefined ? {} : { definitivo }),
        },
        ahora,
      });
    const reintentar = async () => {
      await reintentarReembolsosFallidos(workerDb, { ahora, limite: 1000 });
    };

    expect((await fallar(false)).pago).toMatchObject({
      reembolsoIntentos: 1,
      reembolsoRechazos: 0,
    });
    await reintentar();
    expect((await fallar(true)).pago).toMatchObject({ reembolsoIntentos: 2, reembolsoRechazos: 1 });
    await reintentar();
    expect((await fallar(undefined)).pago).toMatchObject({
      reembolsoIntentos: 3,
      reembolsoRechazos: 1,
    });
    expect(
      await sqlstate(
        adminDbPool.query("update pago set reembolso_rechazos = 99 where id = $1", [pagoId]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        adminDbPool.query("update pago set reembolso_rechazos = 0 where id = $1", [pagoId]),
      ),
    ).toBe("23514");
  });

  it("pendiente → fallido con error sanitizado; luego puede terminar reembolsado; reembolsado es final", async () => {
    const t = await crearTenant();
    const pagoId = await conReembolsoPendiente(t);
    const f = await registrarReembolso(workerDb, {
      pagoId,
      resultado: {
        estado: "reembolso_fallido",
        error: "mp: 500 'select * from usuario'\n<script>",
      },
      ahora: local(LUNES, "09:00"),
    });
    expect(f.pago.estado).toBe("reembolso_fallido");
    expect(f.pago.ultimoError).toBe("mp: 500 _select _ from usuario___script_");
    expect(f.pago.ultimoError?.length).toBeLessThanOrEqual(100);
    // Repetir el fallo es no-op.
    expect(
      (
        await registrarReembolso(workerDb, {
          pagoId,
          resultado: { estado: "reembolso_fallido", error: "otro" },
          ahora: local(LUNES, "09:05"),
        })
      ).cambio,
    ).toBe(false);
    const ok = await registrarReembolso(workerDb, {
      pagoId,
      resultado: { estado: "reembolsado", reembolsoId: "rf-2" },
      ahora: local(LUNES, "09:10"),
    });
    expect(ok.pago).toMatchObject({ estado: "reembolsado", ultimoError: null });
    expect(
      await codigoPago(
        registrarReembolso(workerDb, {
          pagoId,
          resultado: { estado: "reembolso_fallido", error: "x" },
          ahora: local(LUNES, "09:20"),
        }),
      ),
    ).toBe("transicion_invalida");
    expect(await pagoDe(pagoId)).toMatchObject({ estado: "reembolsado", reembolso_id: "rf-2" });
  });

  it("un pago que no está en reembolso (aprobado, pendiente) o inexistente no se puede marcar", async () => {
    const t = await crearTenant();
    const { pago } = await reservadoPagado(t);
    const aprobadoId = (pago as { id: string }).id;
    expect(
      await codigoPago(
        registrarReembolso(workerDb, {
          pagoId: aprobadoId,
          resultado: { estado: "reembolsado", reembolsoId: "rf-9" },
          ahora: AHORA,
        }),
      ),
    ).toBe("transicion_invalida");
    expect(await pagoDe(aprobadoId)).toMatchObject({ estado: "aprobado", reembolso_id: null });
    expect(
      await codigoPago(
        registrarReembolso(workerDb, {
          pagoId: randomUUID(),
          resultado: { estado: "reembolsado", reembolsoId: "rf-9" },
          ahora: AHORA,
        }),
      ),
    ).toBe("pago_no_encontrado");
    expect(
      await codigoPago(
        registrarReembolso(workerDb, {
          pagoId: aprobadoId,
          resultado: { estado: "reembolsado", reembolsoId: "con espacio" },
          ahora: AHORA,
        }),
      ),
    ).toBe("datos_invalidos");
  });
});

describe("webhook_evento: idempotencia de entregas (S3)", () => {
  it("la primera entrega es nueva; la repetida no, y 'procesado' refleja cerrarWebhookEvento", async () => {
    const eventoId = `ev-${randomUUID().slice(0, 8)}`;
    const ahora = AHORA;
    expect(
      await registrarWebhookEvento(workerDb, { proveedor: "mercadopago", eventoId, ahora }),
    ).toEqual({
      nuevo: true,
      procesado: false,
      intento: 0,
    });
    // Un crash antes de cerrar: la repetición debe reprocesar.
    expect(
      await registrarWebhookEvento(workerDb, { proveedor: "mercadopago", eventoId, ahora }),
    ).toEqual({
      nuevo: false,
      procesado: false,
      intento: 0,
    });
    await cerrarWebhookEvento(workerDb, {
      proveedor: "mercadopago",
      eventoId,
      resultado: "confirmado",
      ahora: min(ahora, 1),
    });
    expect(
      await registrarWebhookEvento(workerDb, { proveedor: "mercadopago", eventoId, ahora }),
    ).toEqual({
      nuevo: false,
      procesado: true,
      intento: 0,
    });
    const filas = await q("select * from webhook_evento where evento_id = $1", [eventoId]);
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ proveedor: "mercadopago", resultado: "confirmado" });
  });

  it("entregas simultáneas del mismo evento: exactamente una es nueva", async () => {
    const eventoId = `ev-${randomUUID().slice(0, 8)}`;
    const rs = await Promise.all(
      Array.from({ length: 8 }, () =>
        registrarWebhookEvento(workerDb, { proveedor: "mercadopago", eventoId, ahora: AHORA }),
      ),
    );
    expect(rs.filter((r) => r.nuevo)).toHaveLength(1);
    expect(await q("select 1 from webhook_evento where evento_id = $1", [eventoId])).toHaveLength(
      1,
    );
  });

  it("rechaza proveedor desconocido, ids inválidos y eventos inexistentes sin filtrar nada", async () => {
    expect(
      await codigoPago(
        registrarWebhookEvento(workerDb, {
          proveedor: "stripe" as never,
          eventoId: "a",
          ahora: AHORA,
        }),
      ),
    ).toBe("datos_invalidos");
    expect(
      await codigoPago(
        registrarWebhookEvento(workerDb, {
          proveedor: "mercadopago",
          eventoId: "a b'--",
          ahora: AHORA,
        }),
      ),
    ).toBe("datos_invalidos");
    expect(
      await codigoPago(
        cerrarWebhookEvento(workerDb, {
          proveedor: "mercadopago",
          eventoId: "no-existe",
          resultado: "x",
          ahora: AHORA,
        }),
      ),
    ).toBe("pago_no_encontrado");
  });
});

describe("traducirErrorPago: nunca filtra SQL ni datos", () => {
  it("un 'Failed query' de drizzle o un SQLSTATE desconocido se vuelven error_base genérico", () => {
    const fallo = new Error("Failed query: insert into pago (...) params: 3000,abc");
    const t1 = traducirErrorPago(fallo) as PagoError;
    expect(t1).toBeInstanceOf(PagoError);
    expect(t1.codigo).toBe("error_base");
    expect(t1.message).not.toMatch(/insert|params|3000/);
    expect(t1.cause).toBeUndefined();
    const t2 = traducirErrorPago(Object.assign(new Error("boom"), { code: "XX000" })) as PagoError;
    expect(t2.codigo).toBe("error_base");
    // Los errores que no son de base se devuelven tal cual.
    const bug = new TypeError("bug");
    expect(traducirErrorPago(bug)).toBe(bug);
  });
});

// ---------------------------------------------------------------------------
// Base de datos: mp_cuenta (S3) — tokens cifrados, solo owners
// ---------------------------------------------------------------------------

describe("mp_cuenta: tokens cifrados visibles solo para owners (S3)", () => {
  const cifrado = (s: string) => `v1:${Buffer.from(s).toString("base64")}`;

  function insertarCuenta(ctx: { usuarioId: string; negocioId: string }, db: Db = appDb) {
    return withTenant(db, ctx, (tx) =>
      tx.execute(
        sql`insert into mp_cuenta (negocio_id, mp_user_id, access_token_cifrado, refresh_token_cifrado, expira_at, scope)
            values (${ctx.negocioId}, '12345', ${cifrado("access")}, ${cifrado("refresh")}, ${new Date(AHORA.getTime() + 3_600_000).toISOString()}, 'offline_access read write')`,
      ),
    );
  }

  it("el owner conecta, lee y actualiza la cuenta de su negocio; el valor guardado es el texto cifrado opaco", async () => {
    const t = await crearTenant();
    await insertarCuenta(asOwner(t));
    const filas = await withTenant(appDb, asOwner(t), (tx) =>
      tx.execute(sql`select * from mp_cuenta`),
    );
    expect(filas.rows).toHaveLength(1);
    expect(filas.rows[0]).toMatchObject({
      negocio_id: t.negocioId,
      mp_user_id: "12345",
      access_token_cifrado: cifrado("access"),
      refresh_token_cifrado: cifrado("refresh"),
    });
    const upd = await withTenant(appDb, asOwner(t), (tx) =>
      tx.execute(sql`update mp_cuenta set access_token_cifrado = ${cifrado("nuevo")}`),
    );
    expect(upd.rowCount).toBe(1);
    // Uno por negocio.
    expect(await sqlstate(insertarCuenta(asOwner(t)))).toBe("23505");
  });

  it("el staff NO puede leer los tokens ni conectar, cambiar o borrar la cuenta", async () => {
    const t = await crearTenant();
    await insertarCuenta(asOwner(t));
    const leidas = await withTenant(appDb, asStaff(t), (tx) =>
      tx.execute(sql`select access_token_cifrado, refresh_token_cifrado from mp_cuenta`),
    );
    expect(leidas.rows).toHaveLength(0);
    const porId = await withTenant(appDb, asStaff(t), (tx) =>
      tx.execute(sql`select * from mp_cuenta where negocio_id = ${t.negocioId}`),
    );
    expect(porId.rows).toHaveLength(0);
    const upd = await withTenant(appDb, asStaff(t), (tx) =>
      tx.execute(sql`update mp_cuenta set access_token_cifrado = 'robado'`),
    );
    expect(upd.rowCount).toBe(0);
    const del = await withTenant(appDb, asStaff(t), (tx) => tx.execute(sql`delete from mp_cuenta`));
    expect(del.rowCount).toBe(0);
    expect(await sqlstate(insertarCuenta(asStaff(t)))).toBe("42501");
    const [fila] = await q("select access_token_cifrado from mp_cuenta where negocio_id = $1", [
      t.negocioId,
    ]);
    expect(fila?.access_token_cifrado).toBe(cifrado("access"));
  });

  it("otro negocio no ve nada ni puede escribir en la cuenta ajena", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    await insertarCuenta(asOwner(a));
    // El owner de B (con su propio contexto) no ve la cuenta de A.
    const vistas = await withTenant(appDb, asOwner(b), (tx) =>
      tx.execute(sql`select * from mp_cuenta`),
    );
    expect(vistas.rows).toHaveLength(0);
    // Ni siquiera apuntando el contexto al negocio de A: no es owner allí.
    const cruzado = await withTenant(appDb, { usuarioId: b.owner, negocioId: a.negocioId }, (tx) =>
      tx.execute(sql`select * from mp_cuenta`),
    );
    expect(cruzado.rows).toHaveLength(0);
    // Insertar una cuenta del negocio A con contexto B, o de A siendo owner de B, falla.
    expect(
      await sqlstate(
        withTenant(appDb, asOwner(b), (tx) =>
          tx.execute(
            sql`insert into mp_cuenta (negocio_id, mp_user_id, access_token_cifrado, refresh_token_cifrado, expira_at, scope)
                values (${a.negocioId}, '1', 'x', 'y', now(), 's')`,
          ),
        ),
      ),
    ).toBe("42501");
    const upd = await withTenant(appDb, asOwner(b), (tx) =>
      tx.execute(sql`update mp_cuenta set access_token_cifrado = 'pisado'`),
    );
    expect(upd.rowCount).toBe(0);
    expect(
      (
        await q("select access_token_cifrado from mp_cuenta where negocio_id = $1", [a.negocioId])
      )[0]?.access_token_cifrado,
    ).toBe(cifrado("access"));
  });

  it("sin contexto de tenant no se ve nada; el worker lee y renueva tokens pero no crea ni borra cuentas", async () => {
    const t = await crearTenant();
    await insertarCuenta(asOwner(t));
    const sinContexto = await appDb.execute(sql`select * from mp_cuenta`);
    expect(sinContexto.rows).toHaveLength(0);
    const vistas = await workerDb.execute(
      sql`select access_token_cifrado from mp_cuenta where negocio_id = ${t.negocioId}`,
    );
    expect(vistas.rows).toHaveLength(1);
    const renovado = await workerDb.execute(
      sql`update mp_cuenta set access_token_cifrado = ${cifrado("renovado")}, expira_at = now() + interval '6 hours'
          where negocio_id = ${t.negocioId}`,
    );
    expect(renovado.rowCount).toBe(1);
    expect(
      await sqlstate(
        workerDb.execute(
          sql`update mp_cuenta set mp_user_id = 'otro' where negocio_id = ${t.negocioId}`,
        ),
      ),
    ).toBe("42501");
    expect(
      await sqlstate(
        workerDb.execute(sql`delete from mp_cuenta where negocio_id = ${t.negocioId}`),
      ),
    ).toBe("42501");
    expect(await sqlstate(insertarCuenta(asOwner(t), workerDb))).toBe("42501");
  });

  it("CHECK: tokens vacíos se rechazan", async () => {
    const t = await crearTenant();
    expect(
      await constraintOf(
        adminDbPool.query(
          `insert into mp_cuenta (negocio_id, mp_user_id, access_token_cifrado, refresh_token_cifrado, expira_at, scope)
           values ($1, '1', '', 'y', now(), 's')`,
          [t.negocioId],
        ),
      ),
    ).toBe("mp_cuenta_tokens_check");
  });
});

// ---------------------------------------------------------------------------
// Base de datos: pago (RLS, grants, guards)
// ---------------------------------------------------------------------------

describe("pago: RLS y guards para turnia_app", () => {
  it("los miembros leen los pagos de su negocio; otro negocio y sin contexto no ven nada", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const { pago } = await conSena(a);
    const pagoId = (pago as { id: string }).id;
    for (const ctx of [asOwner(a), asStaff(a)]) {
      const r = await withTenant(appDb, ctx, (tx) => tx.execute(sql`select id from pago`));
      expect(r.rows.map((x) => x.id)).toEqual([pagoId]);
    }
    const otro = await withTenant(appDb, asOwner(b), (tx) => tx.execute(sql`select id from pago`));
    expect(otro.rows).toHaveLength(0);
    expect((await appDb.execute(sql`select id from pago`)).rows).toHaveLength(0);
  });

  it("el staff no puede aprobar un pago, fijar mp_payment_id, cambiar el monto ni borrar", async () => {
    const t = await crearTenant();
    const { pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    const intentos = [
      `update pago set estado = 'aprobado' where id = '${pagoId}'`,
      `update pago set estado = 'aprobado', mp_payment_id = 'x', aprobado_at = now() where id = '${pagoId}'`,
      `update pago set mp_payment_id = 'x' where id = '${pagoId}'`,
      `update pago set monto = 1 where id = '${pagoId}'`,
      `update pago set reembolso_id = 'r' where id = '${pagoId}'`,
      `delete from pago where id = '${pagoId}'`,
    ];
    for (const intento of intentos) {
      const codigo = await sqlstate(
        withTenant(appDb, asStaff(t), (tx) => tx.execute(sql.raw(intento))),
      );
      expect(["42501", "23514"], intento).toContain(codigo);
    }
    // "aprobado" a secas lo frena el CHECK (falta mp_payment_id/aprobado_at).
    expect(
      await sqlstate(
        withTenant(appDb, asStaff(t), (tx) =>
          tx.execute(sql.raw(`update pago set estado = 'aprobado' where id = '${pagoId}'`)),
        ),
      ),
    ).toBe("23514");
    expect(await pagoDe(pagoId)).toMatchObject({
      estado: "pendiente",
      monto: 3000,
      mp_payment_id: null,
    });
  });

  it("no se puede crear un pago aprobado, con monto distinto a la seña, duplicado, ni sobre un turno ajeno o ya reservado", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const { turno } = await conSena(a);
    const insertar = (
      ctx: { usuarioId: string; negocioId: string },
      turnoId: string,
      negocioId: string,
      monto: number,
      estado = "pendiente",
    ) =>
      withTenant(appDb, ctx, (tx) =>
        tx.execute(
          // turnia_app solo puede insertar (negocio_id, turno_id, monto): nombrar `estado` ya es 42501.
          estado === "pendiente"
            ? sql`insert into pago (negocio_id, turno_id, monto)
                  values (${negocioId}, ${turnoId}, ${monto})`
            : sql`insert into pago (negocio_id, turno_id, monto, estado)
                  values (${negocioId}, ${turnoId}, ${monto}, ${estado}::pago_estado)`,
        ),
      );
    // Ese turno ya tiene su pago (UNIQUE turno_id).
    expect(await sqlstate(insertar(asStaff(a), turno.id, a.negocioId, 3000))).toBe("23505");
    const otro = await conSena(a, { inicio: local(LUNES, "11:00") });
    await q("delete from pago where turno_id = $1", [otro.turno.id]);
    expect(await constraintOf(insertar(asStaff(a), otro.turno.id, a.negocioId, 2999))).toBe(
      "pago_monto_turno",
    );
    // Un pago "aprobado" ni siquiera puede nombrarse al insertar (GRANT por columna).
    expect(await sqlstate(insertar(asStaff(a), otro.turno.id, a.negocioId, 3000, "aprobado"))).toBe(
      "42501",
    );
    // El guard sigue protegiendo a quien sí pueda escribir `estado` (p. ej. el rol dueño).
    expect(
      await constraintOf(
        adminDbPool.query(
          "insert into pago (negocio_id, turno_id, monto, estado) values ($1, $2, 3000, 'aprobado')",
          [a.negocioId, otro.turno.id],
        ),
      ),
    ).toBe("pago_estado_inicial");
    // El turno de otro negocio no se ve (RLS) y el negocio del pago no coincide con el activo.
    expect(await constraintOf(insertar(asStaff(b), otro.turno.id, a.negocioId, 3000))).toBe(
      "pago_turno_pendiente",
    );
    expect(await constraintOf(insertar(asStaff(b), otro.turno.id, b.negocioId, 3000))).toBe(
      "pago_turno_pendiente",
    );
    expect(await q("select 1 from pago where turno_id = $1", [otro.turno.id])).toHaveLength(0);
    // Un turno ya reservado no admite un pago nuevo.
    const reservado = await reservarTurno(appDb, asStaff(a), {
      servicioId: a.corte,
      profesionalId: a.profesionalB,
      inicio: local(LUNES, "12:00"),
      cliente: CLIENTE,
      ahora: AHORA,
    });
    expect(await constraintOf(insertar(asStaff(a), reservado.id, a.negocioId, 3000))).toBe(
      "pago_turno_pendiente",
    );
  });

  it("máquina de estados del pago (guard): transiciones inválidas y columnas inmutables, aun con el rol dueño", async () => {
    const t = await crearTenant();
    const { pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    const admin = (s: string) => adminDbPool.query(s);
    // pendiente → reembolsado / reembolso_pendiente: no.
    for (const malo of [
      `update pago set estado = 'reembolsado' where id = '${pagoId}'`,
      `update pago set estado = 'reembolso_pendiente', reembolso_motivo = 'pago_tardio', reembolso_solicitado_at = now() where id = '${pagoId}'`,
    ]) {
      expect(await constraintOf(admin(malo)), malo).toBeDefined();
    }
    expect(await constraintOf(admin(`update pago set monto = 5 where id = '${pagoId}'`))).toBe(
      "pago_inmutable",
    );
    expect(
      await constraintOf(admin(`update pago set mp_payment_id = 'x' where id = '${pagoId}'`)),
    ).toBe("pago_inmutable"); // solo se fija al aprobar
    await admin(
      `update pago set estado = 'aprobado', mp_payment_id = 'm1', aprobado_at = now() where id = '${pagoId}'`,
    );
    expect(
      await constraintOf(admin(`update pago set mp_payment_id = 'm2' where id = '${pagoId}'`)),
    ).toBe("pago_inmutable");
    expect(
      await constraintOf(admin(`update pago set estado = 'rechazado' where id = '${pagoId}'`)),
    ).toBe("pago_estado_transicion");
    expect(
      await constraintOf(admin(`update pago set estado = 'pendiente' where id = '${pagoId}'`)),
    ).toBe("pago_estado_transicion");
    await admin(
      `update pago set estado = 'reembolso_pendiente', reembolso_motivo = 'cancelado_negocio', reembolso_solicitado_at = now() where id = '${pagoId}'`,
    );
    await admin(
      `update pago set estado = 'reembolsado', reembolso_id = 'r1', reembolsado_at = now() where id = '${pagoId}'`,
    );
    expect(
      await constraintOf(
        admin(`update pago set estado = 'reembolso_pendiente' where id = '${pagoId}'`),
      ),
    ).toBe("pago_estado_transicion");
    expect(
      await constraintOf(admin(`update pago set reembolso_id = 'r2' where id = '${pagoId}'`)),
    ).toBe("pago_inmutable");
    expect(await pagoDe(pagoId)).toMatchObject({ estado: "reembolsado", reembolso_id: "r1" });
  });

  it("CHECKs de consistencia: aprobado exige mp_payment_id; el motivo del reembolso es de la lista", async () => {
    const t = await crearTenant();
    const { pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    expect(
      await constraintOf(
        adminDbPool.query(`update pago set estado = 'aprobado' where id = '${pagoId}'`),
      ),
    ).toBe("pago_aprobado_check");
    await adminDbPool.query(
      `update pago set estado = 'aprobado', mp_payment_id = 'm9', aprobado_at = now() where id = '${pagoId}'`,
    );
    expect(
      await constraintOf(
        adminDbPool.query(
          `update pago set estado = 'reembolso_pendiente', reembolso_motivo = 'porque_si', reembolso_solicitado_at = now() where id = '${pagoId}'`,
        ),
      ),
    ).toBe("pago_reembolso_check");
    expect(
      await constraintOf(
        adminDbPool.query(
          `update pago set ultimo_error = '${"x".repeat(101)}' where id = '${pagoId}'`,
        ),
      ),
    ).toBe("pago_ultimo_error_check");
  });
});

// ---------------------------------------------------------------------------
// Base de datos: webhook_evento y roles
// ---------------------------------------------------------------------------

describe("webhook_evento y roles: turnia_app no tiene acceso", () => {
  it("turnia_app no puede leer, insertar, actualizar ni borrar webhook_evento (ni con contexto de tenant)", async () => {
    const t = await crearTenant();
    const consultas = [
      sql`select * from webhook_evento`,
      sql`insert into webhook_evento (proveedor, evento_id) values ('mercadopago', 'zzz')`,
      sql`update webhook_evento set resultado = 'x'`,
      sql`delete from webhook_evento`,
    ];
    for (const c of consultas) {
      expect(await sqlstate(appDb.execute(c))).toBe("42501");
      expect(await sqlstate(withTenant(appDb, asOwner(t), (tx) => tx.execute(c)))).toBe("42501");
    }
    expect(await q("select 1 from webhook_evento where evento_id = 'zzz'")).toHaveLength(0);
  });

  it("UNIQUE(proveedor, evento_id) también para SQL directo y el worker no borra eventos", async () => {
    const eventoId = `ev-${randomUUID().slice(0, 8)}`;
    await workerDb.execute(
      sql`insert into webhook_evento (proveedor, evento_id) values ('mercadopago', ${eventoId})`,
    );
    expect(
      await sqlstate(
        workerDb.execute(
          sql`insert into webhook_evento (proveedor, evento_id) values ('mercadopago', ${eventoId})`,
        ),
      ),
    ).toBe("23505");
    expect(await sqlstate(workerDb.execute(sql`delete from webhook_evento`))).toBe("42501");
    expect(
      await sqlstate(
        workerDb.execute(
          sql`update webhook_evento set evento_id = 'otro' where evento_id = ${eventoId}`,
        ),
      ),
    ).toBe("42501");
    expect(
      await constraintOf(
        adminDbPool.query(
          "insert into webhook_evento (proveedor, evento_id) values ('stripe', 'x')",
        ),
      ),
    ).toBe("webhook_evento_proveedor_check");
  });

  it("turnia_worker: NOLOGIN, sin BYPASSRLS ni superuser; todas las tablas nuevas con RLS forzada", async () => {
    const [rol] = await q(
      "select rolcanlogin, rolsuper, rolbypassrls from pg_roles where rolname = 'turnia_worker'",
    );
    expect(rol).toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false });
    const tablas = await q(
      "select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('mp_cuenta','pago','webhook_evento') order by 1",
    );
    expect(tablas).toEqual([
      { relname: "mp_cuenta", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "pago", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "webhook_evento", relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });

  it("el worker solo toca estado/cancelado_at/vence_at del turno y no puede crear turnos ni tocar config", async () => {
    const t = await crearTenant();
    const { turno } = await conSena(t);
    expect(
      await sqlstate(workerDb.execute(sql`update turno set precio = 1 where id = ${turno.id}`)),
    ).toBe("42501");
    expect(
      await sqlstate(workerDb.execute(sql`update config_turnos set sena_tipo = 'ninguna'`)),
    ).toBe("42501");
    expect(await sqlstate(workerDb.execute(sql`select * from servicio`))).toBe("42501");
    expect(await sqlstate(workerDb.execute(sql`delete from turno where id = ${turno.id}`))).toBe(
      "42501",
    );
  });
});

// ---------------------------------------------------------------------------
// Base de datos: turno pendiente_sena (trigger, exclusion constraint)
// ---------------------------------------------------------------------------

describe("turno pendiente_sena: constraint y máquina de estados del trigger", () => {
  async function pendiente(t: Tenant, hora = "10:00") {
    const { turno, pago } = await conSena(t, { inicio: local(LUNES, hora) });
    return { id: turno.id, pagoId: (pago as { id: string }).id };
  }
  const upd = (id: string, set: string, db: Db = appDb, t?: Tenant) =>
    t
      ? withTenant(db, asStaff(t), (tx) =>
          tx.execute(sql.raw(`update turno set ${set} where id = '${id}'`)),
        )
      : db.execute(sql.raw(`update turno set ${set} where id = '${id}'`));

  it("pendiente_sena → completado / ausente / de vuelta a reservado sin pago aprobado: rechazado (turno_estado_transicion)", async () => {
    const t = await crearTenant();
    const { id } = await pendiente(t);
    for (const set of [
      "estado = 'completado', vence_at = null",
      "estado = 'ausente', vence_at = null",
      "estado = 'reservado', vence_at = null",
    ]) {
      expect(await constraintOf(upd(id, set, appDb, t)), set).toBe("turno_estado_transicion");
    }
    expect(await turnoDe(id)).toMatchObject({ estado: "pendiente_sena" });
  });

  it("pendiente_sena → reservado solo con un pago aprobado; → cancelado con cancelado_at es válido", async () => {
    const t = await crearTenant();
    const a = await pendiente(t, "10:00");
    await adminDbPool.query(
      `update pago set estado = 'aprobado', mp_payment_id = $2, aprobado_at = now() where id = $1`,
      [a.pagoId, mpId()],
    );
    await upd(a.id, "estado = 'reservado', vence_at = null", appDb, t);
    expect(await turnoDe(a.id)).toMatchObject({ estado: "reservado", vence_at: null });
    const b = await pendiente(t, "11:00");
    await upd(b.id, "estado = 'cancelado', cancelado_at = now(), vence_at = null", appDb, t);
    expect(await turnoDe(b.id)).toMatchObject({ estado: "cancelado" });
    // cancelado es final también desde pendiente_sena.
    expect(await constraintOf(upd(b.id, "estado = 'reservado'", appDb, t))).toBe(
      "turno_estado_transicion",
    );
  });

  it("reservado nunca vuelve a pendiente_sena; vence_at no se extiende ni se cambia a mano", async () => {
    const t = await crearTenant();
    const { id } = await pendiente(t);
    expect(await constraintOf(upd(id, `vence_at = vence_at + interval '1 day'`, appDb, t))).toBe(
      "turno_inmutable",
    );
    const r = await reservarTurno(appDb, asStaff(t), {
      servicioId: t.corte,
      profesionalId: t.profesionalB,
      inicio: local(LUNES, "10:00"),
      cliente: CLIENTE,
      ahora: AHORA,
    });
    expect(await constraintOf(upd(r.id, `estado = 'pendiente_sena'`, appDb, t))).toBe(
      "turno_estado_transicion",
    );
    expect(
      await constraintOf(upd(r.id, `estado = 'pendiente_sena', vence_at = now()`, appDb, t)),
    ).toBe("turno_inmutable");
  });

  it("CHECKs: vence_at ⇔ pendiente_sena y la seña de un pendiente es > 0", async () => {
    const t = await crearTenant();
    const insertar = (estado: string, venceAt: string | null, sena: number, hora: string) =>
      adminDbPool.query(
        `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, vence_at, precio, sena_monto)
         values ($1, $2, $3, 'C', '+5491100000000', $4, $5, $5, $6, $7, 7000, $8)`,
        [
          t.negocioId,
          t.profesionalA,
          t.corte,
          local(LUNES, hora).toISOString(),
          min(local(LUNES, hora), 30).toISOString(),
          estado,
          venceAt,
          sena,
        ],
      );
    const vence = min(AHORA, 30).toISOString();
    expect(await constraintOf(insertar("pendiente_sena", null, 3000, "10:00"))).toBe(
      "turno_vence_at_check",
    );
    expect(await constraintOf(insertar("reservado", vence, 3000, "10:00"))).toBe(
      "turno_vence_at_check",
    );
    expect(await constraintOf(insertar("pendiente_sena", vence, 0, "10:00"))).toBe(
      "turno_pendiente_sena_monto_check",
    );
    await insertar("pendiente_sena", vence, 3000, "10:00");
  });

  it("la exclusion constraint incluye pendiente_sena (SQL directo → 23P01) y un cancelado libera", async () => {
    const t = await crearTenant();
    const { id } = await pendiente(t);
    const directo = () =>
      adminDbPool.query(
        `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, precio, sena_monto)
         values ($1, $2, $3, 'C', '+5491100000000', $4, $5, $5, 'reservado', 7000, 0)`,
        [
          t.negocioId,
          t.profesionalA,
          t.corte,
          local(LUNES, "10:15").toISOString(),
          local(LUNES, "10:45").toISOString(),
        ],
      );
    expect(await sqlstate(directo())).toBe("23P01");
    await adminDbPool.query(
      `update turno set estado = 'cancelado', cancelado_at = now(), vence_at = null where id = $1`,
      [id],
    );
    await directo();
  });

  it("los guards de 0010 siguen: no se puede cambiar precio de un pendiente_sena", async () => {
    const t = await crearTenant();
    const { id } = await pendiente(t);
    expect(await constraintOf(upd(id, "precio = 1", appDb, t))).toBe("turno_inmutable");
  });
});

// ---------------------------------------------------------------------------
// Reembolsos fallidos: reintento acotado
// ---------------------------------------------------------------------------

describe("reembolso_fallido → reembolso_pendiente: reintento acotado a 5 intentos", () => {
  async function reembolsoPendiente(t: Tenant): Promise<string> {
    const { turno, pago } = await reservadoPagado(t);
    await cancelarTurno(appDb, asOwner(t), {
      turnoId: turno.id,
      ahora: local(LUNES, "08:00"),
      quienCancela: "negocio",
    });
    return (pago as { id: string }).id;
  }
  const fallar = (pagoId: string, minuto: number) =>
    registrarReembolso(workerDb, {
      pagoId,
      resultado: { estado: "reembolso_fallido", error: "mp_500" },
      ahora: min(AHORA, minuto),
    });
  const reintentar = (minuto: number) =>
    reintentarReembolsosFallidos(workerDb, { ahora: min(AHORA, minuto), limite: 1000 });

  it("cada fallo suma un intento; con menos de 5 se reintenta (vuelve a reembolso_pendiente y se lista)", async () => {
    const t = await crearTenant();
    const pagoId = await reembolsoPendiente(t);
    expect(await pagoDe(pagoId)).toMatchObject({ reembolso_intentos: 0 });
    for (let i = 1; i < REEMBOLSO_INTENTOS_MAXIMO; i++) {
      const f = await fallar(pagoId, 10 * i);
      expect(f).toMatchObject({ cambio: true, agotado: false });
      expect(f.pago).toMatchObject({ estado: "reembolso_fallido", reembolsoIntentos: i });
      // Reportar el mismo fallo otra vez no cuenta como otro intento.
      expect((await fallar(pagoId, 10 * i + 1)).cambio).toBe(false);
      expect(await pagoDe(pagoId)).toMatchObject({ reembolso_intentos: i });
      const r = await reintentar(10 * i + 2);
      expect(r.reintentados.map((p) => p.id)).toContain(pagoId);
      expect(r.agotados.map((p) => p.id)).not.toContain(pagoId);
      expect(await pagoDe(pagoId)).toMatchObject({
        estado: "reembolso_pendiente",
        reembolso_intentos: i,
      });
      expect(
        (await listarReembolsosPendientes(workerDb, { limite: 1000 })).map((p) => p.id),
      ).toContain(pagoId);
    }
  });

  it("tras 5 fallos queda reembolso_fallido, se informa como agotado y ni el repositorio ni la base lo reintentan", async () => {
    const t = await crearTenant();
    const pagoId = await reembolsoPendiente(t);
    for (let i = 1; i <= REEMBOLSO_INTENTOS_MAXIMO; i++) {
      const f = await fallar(pagoId, 10 * i);
      expect(f.pago.reembolsoIntentos).toBe(i);
      expect(f.agotado).toBe(i === REEMBOLSO_INTENTOS_MAXIMO);
      if (i < REEMBOLSO_INTENTOS_MAXIMO) await reintentar(10 * i + 1);
    }
    const r = await reintentar(100);
    expect(r.reintentados.map((p) => p.id)).not.toContain(pagoId);
    expect(r.agotados.map((p) => p.id)).toContain(pagoId);
    expect(await pagoDe(pagoId)).toMatchObject({
      estado: "reembolso_fallido",
      reembolso_intentos: REEMBOLSO_INTENTOS_MAXIMO,
    });
    // La base también lo impide (SQL directo, aun con el rol dueño).
    expect(
      await constraintOf(
        adminDbPool.query("update pago set estado = 'reembolso_pendiente' where id = $1", [pagoId]),
      ),
    ).toBe("pago_reembolso_intentos");
    // Nadie puede bajar el contador para saltarse el límite.
    expect(
      await constraintOf(
        adminDbPool.query("update pago set reembolso_intentos = 0 where id = $1", [pagoId]),
      ),
    ).toBe("pago_reembolso_intentos");
    expect(
      await sqlstate(
        workerDb.execute(sql`update pago set reembolso_intentos = 0 where id = ${pagoId}`),
      ),
    ).toBe("23514");
    // turnia_app no toca el contador.
    expect(
      await sqlstate(
        withTenant(appDb, asOwner(t), (tx) =>
          tx.execute(sql`update pago set reembolso_intentos = 0 where id = ${pagoId}`),
        ),
      ),
    ).toBe("42501");
    // Un reembolso hecho a mano (confirmado a posteriori) todavía puede cerrarse.
    const ok = await registrarReembolso(workerDb, {
      pagoId,
      resultado: { estado: "reembolsado", reembolsoId: "rf-manual" },
      ahora: min(AHORA, 200),
    });
    expect(ok.pago.estado).toBe("reembolsado");
  });

  it("reintentar valida el límite y no toca pagos que no están en reembolso_fallido", async () => {
    const t = await crearTenant();
    const { pago } = await reservadoPagado(t);
    await expect(
      codigoPago(reintentarReembolsosFallidos(workerDb, { ahora: AHORA, limite: 0 })),
    ).resolves.toBe("datos_invalidos");
    await expect(
      codigoPago(reintentarReembolsosFallidos(workerDb, { ahora: new Date("x"), limite: 5 })),
    ).resolves.toBe("datos_invalidos");
    const antes = await pagoDe((pago as { id: string }).id);
    await reintentar(5);
    expect(await pagoDe((pago as { id: string }).id)).toEqual(antes);
  });
});

// ---------------------------------------------------------------------------
// La máquina de estados de la base y la de core no pueden divergir
// ---------------------------------------------------------------------------

describe("pago: transiciones de la base ≡ TRANSICIONES_PAGO de @turnia/core", () => {
  /** Creates a pago and walks it (as the table owner) to `estado` through legal steps. */
  async function pagoEn(estado: string): Promise<string> {
    const t = await crearTenant();
    const { pago } = await conSena(t);
    const id = (pago as { id: string }).id;
    const pasos: Record<string, string[]> = {
      pendiente: [],
      rechazado: ["update pago set estado = 'rechazado' where id = $1"],
      aprobado: [
        "update pago set estado = 'aprobado', mp_payment_id = 'sync-' || id, aprobado_at = now() where id = $1",
      ],
    };
    pasos.reembolso_pendiente = [
      ...(pasos.aprobado as string[]),
      "update pago set estado = 'reembolso_pendiente', reembolso_motivo = 'pago_tardio', reembolso_solicitado_at = now() where id = $1",
    ];
    pasos.reembolsado = [
      ...pasos.reembolso_pendiente,
      "update pago set estado = 'reembolsado', reembolso_id = 'r', reembolsado_at = now() where id = $1",
    ];
    pasos.reembolso_fallido = [
      ...pasos.reembolso_pendiente,
      "update pago set estado = 'reembolso_fallido', reembolso_intentos = 1 where id = $1",
    ];
    for (const paso of pasos[estado] ?? []) await adminDbPool.query(paso, [id]);
    expect((await pagoDe(id)).estado).toBe(estado);
    return id;
  }

  it("los mismos estados y, para cada par (desde, hacia), el trigger permite exactamente lo que core permite", async () => {
    const estados = (await q("select unnest(enum_range(null::pago_estado))::text as e")).map(
      (r) => r.e as string,
    );
    expect([...estados].sort()).toEqual(Object.keys(TRANSICIONES_PAGO).sort());

    const permitidas: Record<string, string[]> = {};
    const cliente = await adminDbPool.connect();
    try {
      for (const desde of estados) {
        const id = await pagoEn(desde);
        permitidas[desde] = [];
        for (const hacia of estados) {
          if (hacia === desde) continue;
          await cliente.query("begin");
          try {
            // Solo cambia el estado: el trigger evalúa la transición antes que los CHECKs, así que
            // un error con otra constraint (p. ej. pago_aprobado_check) significa "transición permitida".
            await cliente.query(`update pago set estado = '${hacia}' where id = $1`, [id]);
            permitidas[desde].push(hacia);
          } catch (e) {
            if ((e as { constraint?: string }).constraint !== "pago_estado_transicion") {
              permitidas[desde].push(hacia);
            }
          } finally {
            await cliente.query("rollback");
          }
        }
      }
    } finally {
      cliente.release();
    }
    const core = Object.fromEntries(
      Object.entries(TRANSICIONES_PAGO).map(([d, hs]) => [d, [...hs].sort()]),
    );
    const db = Object.fromEntries(Object.entries(permitidas).map(([d, hs]) => [d, [...hs].sort()]));
    expect(db).toEqual(core);
  });
});

// ---------------------------------------------------------------------------
// Privilegios mínimos de turnia_worker
// ---------------------------------------------------------------------------

describe("turnia_worker: mínimo privilegio", () => {
  it("no lee datos personales del turno (cliente_*), ni precio, ni con select *; las columnas que necesita sí", async () => {
    const t = await crearTenant();
    const { turno } = await conSena(t);
    for (const consulta of [
      sql`select cliente_telefono from turno where id = ${turno.id}`,
      sql`select cliente_nombre from turno where id = ${turno.id}`,
      sql`select * from turno where id = ${turno.id}`,
      sql`select precio from turno where id = ${turno.id}`,
      sql`select id from turno where cliente_telefono = ${CLIENTE.telefono}`,
      sql`update turno set estado = estado where cliente_nombre is not null`,
    ]) {
      expect(await sqlstate(workerDb.execute(consulta))).toBe("42501");
    }
    const ok = await workerDb.execute(
      sql`select id, negocio_id, profesional_id, servicio_id, inicio, fin, estado,
                 sena_monto, vence_at, cancelado_at
          from turno where id = ${turno.id}`,
    );
    expect(ok.rows).toHaveLength(1);
  });

  it("confirmarPago, vencerPendientes y registrarReembolso siguen funcionando sin esas columnas", async () => {
    const t = await crearTenant();
    const a = await conSena(t, { inicio: local(LUNES, "10:00") });
    const b = await conSena(t, { inicio: local(LUNES, "11:00") });
    const r = await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: a.turno.id,
      mpPaymentId: mpId(),
      monto: 3000,
      ahora: min(AHORA, 5),
    });
    expect(r.resultado).toBe("confirmado");
    expect(r.turno).not.toHaveProperty("clienteTelefono");
    expect(r.turno).not.toHaveProperty("clienteNombre");
    const v = await vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 1000 });
    expect(v.vencidos.map((x) => x.turnoId)).toContain(b.turno.id);
    expect(await turnoDe(b.turno.id)).toMatchObject({ estado: "cancelado" });
  });

  it("no cambia el monto de un pago (42501) ni lee más de mp_cuenta que lo necesario", async () => {
    const t = await crearTenant();
    const { pago } = await conSena(t);
    const pagoId = (pago as { id: string }).id;
    expect(
      await sqlstate(workerDb.execute(sql`update pago set monto = 1 where id = ${pagoId}`)),
    ).toBe("42501");
    expect(await pagoDe(pagoId)).toMatchObject({ monto: 3000 });
    expect(await sqlstate(workerDb.execute(sql`select scope from mp_cuenta`))).toBe("42501");
    expect(await sqlstate(workerDb.execute(sql`select * from mp_cuenta`))).toBe("42501");
  });

  it("solo puede insertar pagos ya en reembolso por duplicado o monto distinto; nunca pendientes ni aprobados", async () => {
    const t = await crearTenant();
    const { turno } = await reservadoPagado(t);
    const insertar = (estado: string, motivo: string | null, mp = mpId()) =>
      workerDb.execute(
        sql.raw(
          `insert into pago (negocio_id, turno_id, monto, estado, mp_payment_id, aprobado_at, reembolso_motivo, reembolso_solicitado_at)
           values ('${t.negocioId}', '${turno.id}', 3000, '${estado}', '${mp}', now(), ${motivo ? `'${motivo}'` : "null"}, ${motivo ? "now()" : "null"})`,
        ),
      );
    // 23514: el trigger rechaza un estado inicial que no sea pendiente / reembolso_pendiente antes que la RLS.
    expect(await sqlstate(insertar("aprobado", null))).toBe("23514");
    // Otro motivo: lo frena el trigger (23514), y la política de turnia_worker también lo haría.
    expect(await sqlstate(insertar("reembolso_pendiente", "cancelado_negocio"))).toBe("23514");
    expect(await sqlstate(insertar("reembolso_pendiente", "pago_tardio"))).toBe("23514");
    expect(await sqlstate(insertar("reembolso_pendiente", null))).toBe("23514");
    await insertar("reembolso_pendiente", "pago_duplicado");
    await insertar("reembolso_pendiente", "monto_distinto");
    // turnia_app no puede insertar nada de esto.
    expect(
      await sqlstate(
        withTenant(appDb, asStaff(t), (tx) =>
          tx.execute(
            sql`insert into pago (negocio_id, turno_id, monto, estado, mp_payment_id, aprobado_at, reembolso_motivo, reembolso_solicitado_at)
                values (${t.negocioId}, ${turno.id}, 3000, 'reembolso_pendiente', 'x1', now(), 'pago_duplicado', now())`,
          ),
        ),
      ),
    ).toBe("42501");
  });
});
