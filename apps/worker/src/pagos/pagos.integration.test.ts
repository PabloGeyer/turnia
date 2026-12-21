import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cifrarToken, descifrarToken } from "@turnia/core";
import {
  cancelarTurno,
  getDatabaseUrl,
  registrarWebhookEvento,
  reservarConSena,
  schema,
} from "@turnia/db";
import { tolerateForcedTermination } from "@turnia/db/testing";
import {
  crearProveedorPagosFalso,
  ErrorPagos,
  type ProveedorPagos,
  type ProveedorPagosFalso,
} from "@turnia/pagos";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getRedisUrl } from "../config.js";
import { crearConexionRedis } from "../ejemplo.js";
import { createHealthServer } from "../health.js";
import { crearSistemaPagos, type SistemaPagos } from "./cola.js";
import { ejecutarReembolsos, ejecutarReintentos } from "./reembolsos.js";
import { referenciaExterna } from "./tokens.js";
import { ejecutarVencer } from "./vencer.js";
import { crearManejadorWebhook, eventoIdDe, WEBHOOK_PATH } from "./webhook.js";

const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/drizzle",
);
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const sufijo = randomUUID().replace(/-/g, "").slice(0, 16);
const appRole = `turnia_wk_app_${sufijo}`;
const workerRole = `turnia_wk_worker_${sufijo}`;
const rolePassword = randomBytes(24).toString("hex");
const CLAVE = new Uint8Array(randomBytes(32));
const SECRETO = "secreto-webhook-de-prueba";

function conBase(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}
function conCredenciales(url: string, user: string, pass: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = pass;
  return u.toString();
}

type Db = ReturnType<typeof drizzle<typeof schema>>;
let adminPool: Pool;
let adminDbPool: Pool;
let appPool: Pool;
let workerPool: Pool;
let appDb: Db;
let workerDb: Db;
const conexion = crearConexionRedis(getRedisUrl());

async function q(text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  return (await adminDbPool.query(text, params)).rows;
}

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
  const dbUrl = conBase(adminUrl, testDbName);
  adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  await migrate(drizzle(adminDbPool, { schema }), { migrationsFolder });
  for (const [rol, grupo] of [
    [appRole, "turnia_app"],
    [workerRole, "turnia_worker"],
  ] as const) {
    await adminDbPool.query(`create role "${rol}" login password '${rolePassword}' nosuperuser`);
    await adminDbPool.query(`grant ${grupo} to "${rol}"`);
  }
  appPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, appRole, rolePassword), max: 6 }),
  );
  workerPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, workerRole, rolePassword), max: 10 }),
  );
  appDb = drizzle(appPool, { schema });
  workerDb = drizzle(workerPool, { schema });
}, 30_000);

afterAll(async () => {
  await appPool.end();
  await workerPool.end();
  await adminDbPool.query(`revoke turnia_app from "${appRole}"`);
  await adminDbPool.query(`revoke turnia_worker from "${workerRole}"`);
  await adminDbPool.query(`drop role "${appRole}"`);
  await adminDbPool.query(`drop role "${workerRole}"`);
  await adminDbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
  await conexion.quit();
});

// ---------------------------------------------------------------------------
// Escenario
// ---------------------------------------------------------------------------

const LUNES = "2030-01-07";
const local = (fecha: string, hora: string) => new Date(`${fecha}T${hora}:00-03:00`);
const AHORA = local("2030-01-06", "12:00");
const min = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const CLIENTE = { nombre: "Cecilia Fernández", telefono: "+54 9 11 5555-0000" };

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
  profesionalA: string;
  corte: string;
  mpUserId: string;
}

async function crearTenant(): Promise<Tenant> {
  const owner = randomUUID();
  const staff = randomUUID();
  const negocioId = randomUUID();
  const profesionalA = randomUUID();
  const corte = randomUUID();
  const mpUserId = String(Math.floor(Math.random() * 1e9) + 1e9);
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
  await q("insert into profesional (id, negocio_id, nombre) values ($1, $2, 'Ana')", [
    profesionalA,
    negocioId,
  ]);
  await q(
    `insert into servicio (id, negocio_id, nombre, duracion_min, precio, margen_min, sena_tipo, sena_valor)
     values ($1, $2, 'Corte', 30, 7000, 0, 'heredar', null)`,
    [corte, negocioId],
  );
  await q(
    "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
    [negocioId, profesionalA, corte],
  );
  for (const dia of [1, 2, 3, 4, 5]) {
    await q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '10:00', '20:00')",
      [negocioId, dia],
    );
  }
  await conectarMp(negocioId, mpUserId, { expiraAt: min(AHORA, 60 * 24 * 30) });
  return { negocioId, owner, staff, profesionalA, corte, mpUserId };
}

async function conectarMp(
  negocioId: string,
  mpUserId: string,
  o: { expiraAt: Date; access?: string; refresh?: string },
) {
  await q(
    `insert into mp_cuenta (negocio_id, mp_user_id, access_token_cifrado, refresh_token_cifrado, expira_at, scope)
     values ($1, $2, $3, $4, $5, 'offline_access read write')
     on conflict (negocio_id) do update set access_token_cifrado = excluded.access_token_cifrado,
       refresh_token_cifrado = excluded.refresh_token_cifrado, expira_at = excluded.expira_at`,
    [
      negocioId,
      mpUserId,
      cifrarToken(o.access ?? "falso-access-semilla", CLAVE),
      cifrarToken(o.refresh ?? "falso-refresh-semilla", CLAVE),
      o.expiraAt,
    ],
  );
}

async function reservar(t: Tenant, hora = "10:00") {
  const { turno, pago } = await reservarConSena(
    appDb,
    { usuarioId: t.staff, negocioId: t.negocioId },
    {
      servicioId: t.corte,
      profesionalId: t.profesionalA,
      inicio: local(LUNES, hora),
      cliente: CLIENTE,
      ahora: AHORA,
    },
  );
  if (!pago) throw new Error("se esperaba un pago");
  return { turno, pago };
}

async function turnoDe(id: string) {
  return (await q("select * from turno where id = $1", [id]))[0] as Record<string, unknown>;
}
async function pagoDeTurno(turnoId: string) {
  return await q("select * from pago where turno_id = $1 order by creado_at", [turnoId]);
}

/** Link + payment as the fake MP would have them for this turno. */
async function pagarEnMp(
  fake: ProveedorPagosFalso,
  t: Tenant,
  turnoId: string,
  o: { fechaAprobacion?: Date; estado?: "aprobado" | "rechazado" | "pendiente"; ref?: string } = {},
): Promise<string> {
  const link = await fake.crearLinkDePago({
    accessToken: "x",
    turnoId,
    negocioNombre: "Negocio",
    servicio: "Corte",
    monto: 3000,
    venceAt: min(AHORA, 30),
    notificationUrl: "https://turnia.invalid/webhooks/mercadopago",
    externalReference: o.ref ?? referenciaExterna(t.negocioId, turnoId),
    idempotencyKey: randomUUID(),
  });
  return fake.simularPago(link.preferenciaId, {
    ...(o.fechaAprobacion ? { fechaAprobacion: o.fechaAprobacion } : {}),
    ...(o.estado ? { estado: o.estado } : {}),
  });
}

// ---------------------------------------------------------------------------
// Sistema bajo prueba
// ---------------------------------------------------------------------------

let reloj = AHORA;
let logs: { evento: string; datos: Record<string, unknown> }[] = [];
let falso: ProveedorPagosFalso;
let proveedor: ProveedorPagos;
let consultas: string[];
let fallosConsulta: ErrorPagos[];
let refrescos: string[];
let sistema: SistemaPagos;
let cerrarServidor: () => Promise<void>;
let base: string;

const log = (evento: string, datos: Record<string, unknown> = {}) => {
  logs.push({ evento, datos });
};
const deps = () => ({ db: workerDb, proveedor, clave: CLAVE, ahora: () => reloj, log });

beforeEach(async () => {
  await q("delete from pago");
  await q("delete from turno");
  await q("delete from webhook_evento");
  reloj = AHORA;
  logs = [];
  consultas = [];
  refrescos = [];
  fallosConsulta = [];
  falso = crearProveedorPagosFalso();
  proveedor = {
    ...falso,
    async consultarPago(i) {
      consultas.push(i.accessToken);
      const fallo = fallosConsulta.shift();
      if (fallo) throw fallo;
      return falso.consultarPago(i);
    },
    async refrescarToken(i) {
      refrescos.push(i.refreshToken);
      return falso.refrescarToken(i);
    },
  };
  sistema = crearSistemaPagos({
    conexion,
    nombreCola: `pagos-test-${randomUUID()}`,
    ...deps(),
    reintentos: { intentos: 3, esperaMs: 20 },
    // The tests drive the refund job by hand, so it must not race with an automatic one.
    dispararReembolsos: false,
  });
  const manejador = crearManejadorWebhook({
    secret: SECRETO,
    ahora: () => Date.now(),
    registrar: (eventoId) =>
      registrarWebhookEvento(workerDb, { proveedor: "mercadopago", eventoId, ahora: new Date() }),
    encolar: (e) => sistema.encolarEvento(e),
    log,
  });
  const server = createHealthServer({ checkRedis: async () => {}, webhook: manejador });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cerrarServidor = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await cerrarServidor();
  await sistema.close({ limpiar: true });
});

async function entregar(paymentId: string, userId: string, requestId = randomUUID()) {
  const ts = Math.floor(Date.now() / 1000);
  const manifest = `id:${paymentId.toLowerCase()};request-id:${requestId};ts:${ts};`;
  const firma = `ts=${ts},v1=${createHmac("sha256", SECRETO).update(manifest).digest("hex")}`;
  const res = await fetch(`${base}${WEBHOOK_PATH}?data.id=${paymentId}&type=payment`, {
    method: "POST",
    headers: {
      "x-signature": firma,
      "x-request-id": requestId,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      type: "payment",
      action: "payment.updated",
      data: { id: paymentId },
      user_id: userId,
    }),
  });
  return { res, eventoId: eventoIdDe(paymentId, requestId) };
}

async function esperarProcesado(eventoId: string, ms = 10_000): Promise<string | null> {
  const limite = Date.now() + ms;
  while (Date.now() < limite) {
    const f = await q("select procesado_at, resultado from webhook_evento where evento_id = $1", [
      eventoId,
    ]);
    if (f[0]?.procesado_at) return f[0].resultado as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("el evento no se procesó a tiempo");
}

const textoLogs = () => JSON.stringify(logs);

// ---------------------------------------------------------------------------

describe("webhook → cola → confirmar pago (S1, S3, S4)", () => {
  it("pago aprobado antes del vencimiento: turno reservado y pago aprobado, evento cerrado", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);

    const { res, eventoId } = await entregar(paymentId, t.mpUserId);

    expect(res.status).toBe(200);
    expect(await esperarProcesado(eventoId)).toBe("confirmado");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "reservado", vence_at: null });
    const [pago] = await pagoDeTurno(turno.id);
    expect(pago).toMatchObject({ estado: "aprobado", mp_payment_id: paymentId, monto: 3000 });
    // La fuente de verdad es la consulta a MP, con el token descifrado del negocio.
    expect(consultas).toEqual(["falso-access-semilla"]);
    expect(textoLogs()).not.toContain("falso-access-semilla");
    expect(textoLogs()).not.toContain(CLIENTE.telefono);
    expect(textoLogs()).not.toContain(CLIENTE.nombre);
  });

  it("entregas duplicadas (concurrentes y posteriores): un solo job y un solo efecto", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);
    const requestId = randomUUID();

    const rs = await Promise.all([
      entregar(paymentId, t.mpUserId, requestId),
      entregar(paymentId, t.mpUserId, requestId),
      entregar(paymentId, t.mpUserId, requestId),
    ]);
    expect(rs.map((r) => r.res.status)).toEqual([200, 200, 200]);
    await esperarProcesado(rs[0]?.eventoId ?? "");
    const otra = await entregar(paymentId, t.mpUserId, requestId);
    expect(otra.res.status).toBe(200);

    const jobs = await sistema.queue.getJobs(
      ["completed", "waiting", "active", "delayed", "failed"],
      0,
      -1,
    );
    expect(jobs.filter((j) => j.name === "procesar-pago")).toHaveLength(1);
    expect(await q("select count(*)::int as n from webhook_evento")).toEqual([{ n: 1 }]);
    expect(consultas).toHaveLength(1);
    expect(await pagoDeTurno(turno.id)).toHaveLength(1);
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "reservado" });
  });

  it("el mismo pago notificado con otro x-request-id no duplica el efecto (confirmarPago es idempotente)", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);

    const a = await entregar(paymentId, t.mpUserId);
    expect(await esperarProcesado(a.eventoId)).toBe("confirmado");
    const b = await entregar(paymentId, t.mpUserId);
    expect(await esperarProcesado(b.eventoId)).toBe("ya_procesado");

    expect(await pagoDeTurno(turno.id)).toHaveLength(1);
  });

  it("pago aprobado en plazo pero procesado después de que venció el turno: se reembolsa, no se pierde la plata (S6, S7)", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    // MP lo cobró a los 29 min, pero el job corre recién a los 45 y el barrido ya liberó el horario.
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 29) });
    reloj = min(AHORA, 45);
    await ejecutarVencer(deps());
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "cancelado" });

    const { eventoId } = await entregar(paymentId, t.mpUserId);

    expect(await esperarProcesado(eventoId)).toBe("tardio");
    expect(await pagoDeTurno(turno.id)).toMatchObject([{ estado: "reembolso_pendiente" }]);
    await ejecutarReembolsos(deps());
    expect(await pagoDeTurno(turno.id)).toMatchObject([{ estado: "reembolsado" }]);
  });

  it("pago tardío (aprobado después del plazo): reembolso_pendiente y luego reembolsado por el job (S7)", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 40) });
    reloj = min(AHORA, 41);

    const { eventoId } = await entregar(paymentId, t.mpUserId);

    expect(await esperarProcesado(eventoId)).toBe("tardio");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "cancelado" });
    expect(await pagoDeTurno(turno.id)).toMatchObject([{ estado: "reembolso_pendiente" }]);

    const r = await ejecutarReembolsos(deps());

    expect(r).toMatchObject({ reembolsados: 1, fallidos: 0 });
    const [pago] = await pagoDeTurno(turno.id);
    expect(pago).toMatchObject({ estado: "reembolsado", reembolso_intentos: 1 });
    expect(falso.reembolsos).toHaveLength(1);
    expect(falso.reembolsos[0]?.paymentId).toBe(paymentId);
    // Correr de nuevo no pide otro reembolso.
    await ejecutarReembolsos(deps());
    expect(falso.reembolsos).toHaveLength(1);
  });

  it("un pago no aprobado en MP no cambia nada y el evento queda cerrado", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { estado: "rechazado" });

    const { eventoId } = await entregar(paymentId, t.mpUserId);

    expect(await esperarProcesado(eventoId)).toBe("no_aprobado");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "pendiente_sena" });
    expect((await pagoDeTurno(turno.id))[0]).toMatchObject({ estado: "pendiente" });
  });

  it("external_reference de otro negocio: falla permanente, no confirma nada", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, {
      fechaAprobacion: min(AHORA, 5),
      ref: referenciaExterna(otro.negocioId, turno.id),
    });
    reloj = min(AHORA, 6);

    const { eventoId } = await entregar(paymentId, t.mpUserId);

    expect(await esperarProcesado(eventoId)).toBe("referencia_invalida");
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "pendiente_sena" });
    expect(consultas).toHaveLength(1);
  });

  it("cuenta de MP desconocida: falla permanente sin consultar a MP", async () => {
    const { eventoId } = await entregar("555", "000000");

    expect(await esperarProcesado(eventoId)).toBe("cuenta_desconocida");
    expect(consultas).toEqual([]);
  });

  it("error transitorio (red, rate limit): reintenta con backoff y termina confirmando", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);
    fallosConsulta.push(
      new ErrorPagos("red", "Sin conexión con Mercado Pago"),
      new ErrorPagos("rate_limit", "Demasiadas consultas", 429),
    );

    const { eventoId } = await entregar(paymentId, t.mpUserId);

    expect(await esperarProcesado(eventoId)).toBe("confirmado");
    expect(consultas).toHaveLength(3);
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "reservado" });
  });

  it("error permanente (token inválido): no reintenta y cierra el evento con el código", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 5) });
    fallosConsulta.push(new ErrorPagos("token_invalido", "Token inválido", 401));

    const { eventoId } = await entregar(paymentId, t.mpUserId);

    expect(await esperarProcesado(eventoId)).toBe("mp_token_invalido");
    expect(consultas).toHaveLength(1);
    expect(await turnoDe(turno.id)).toMatchObject({ estado: "pendiente_sena" });
  });

  it("errores transitorios que no ceden: tras el último intento cierra el evento y deja una alerta", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 5) });
    for (let i = 0; i < 5; i++) fallosConsulta.push(new ErrorPagos("red", "Sin conexión"));

    const { eventoId } = await entregar(paymentId, t.mpUserId);

    expect(await esperarProcesado(eventoId)).toBe("reintentos_agotados");
    expect(consultas).toHaveLength(3);
    expect(logs.some((l) => l.evento === "pago.webhook_agotado")).toBe(true);
  });

  it("renueva el token vencido, guarda el nuevo cifrado y consulta con el token nuevo", async () => {
    const t = await crearTenant();
    await conectarMp(t.negocioId, t.mpUserId, { expiraAt: min(AHORA, -10) });
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);

    const { eventoId } = await entregar(paymentId, t.mpUserId);

    expect(await esperarProcesado(eventoId)).toBe("confirmado");
    expect(refrescos).toEqual(["falso-refresh-semilla"]);
    const [cuenta] = await q("select * from mp_cuenta where negocio_id = $1", [t.negocioId]);
    const nuevoAccess = descifrarToken(cuenta?.access_token_cifrado as string, CLAVE);
    expect(nuevoAccess).not.toBe("falso-access-semilla");
    expect(nuevoAccess.startsWith("falso-access-")).toBe(true);
    expect(descifrarToken(cuenta?.refresh_token_cifrado as string, CLAVE)).toMatch(
      /^falso-refresh-/,
    );
    expect(new Date(String(cuenta?.expira_at)).getTime()).toBeGreaterThan(reloj.getTime());
    expect(consultas).toEqual([nuevoAccess]);
    expect(textoLogs()).not.toContain("falso-access");
    expect(textoLogs()).not.toContain("falso-refresh");
  });

  it("dos jobs a la vez con el token vencido renuevan una sola vez", async () => {
    const t = await crearTenant();
    await conectarMp(t.negocioId, t.mpUserId, { expiraAt: min(AHORA, -10) });
    const a = await reservar(t, "10:00");
    const b = await reservar(t, "11:00");
    const pa = await pagarEnMp(falso, t, a.turno.id, { fechaAprobacion: min(AHORA, 5) });
    const pb = await pagarEnMp(falso, t, b.turno.id, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);

    const [ea, eb] = await Promise.all([entregar(pa, t.mpUserId), entregar(pb, t.mpUserId)]);

    expect(await esperarProcesado(ea.eventoId)).toBe("confirmado");
    expect(await esperarProcesado(eb.eventoId)).toBe("confirmado");
    expect(refrescos).toHaveLength(1);
  });
});

describe("vencer-pendientes (S6)", () => {
  it("libera los horarios vencidos, en lotes, y deja los vigentes", async () => {
    const t = await crearTenant();
    const a = await reservar(t, "10:00");
    const b = await reservar(t, "11:00");
    const c = await reservar(t, "12:00");
    reloj = min(AHORA, 31);

    const r = await ejecutarVencer({ ...deps(), lote: 2 });

    expect(r.vencidos).toBe(3);
    for (const x of [a, b, c]) {
      expect(await turnoDe(x.turno.id)).toMatchObject({ estado: "cancelado" });
      expect((await pagoDeTurno(x.turno.id))[0]).toMatchObject({ estado: "rechazado" });
    }
    // El horario volvió a estar libre.
    await expect(reservar(t, "10:00")).resolves.toBeDefined();
    expect(logs.find((l) => l.evento === "pago.vencidos")?.datos).toEqual({ cantidad: 3 });
  });

  it("no toca un turno cuyo plazo no venció", async () => {
    const t = await crearTenant();
    const a = await reservar(t);
    reloj = min(AHORA, 29);

    expect((await ejecutarVencer(deps())).vencidos).toBe(0);

    expect(await turnoDe(a.turno.id)).toMatchObject({ estado: "pendiente_sena" });
  });
});

describe("reembolsos (S7, S8)", () => {
  async function pagadoYReservado(t: Tenant, hora = "10:00") {
    const { turno } = await reservar(t, hora);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);
    const { eventoId } = await entregar(paymentId, t.mpUserId);
    expect(await esperarProcesado(eventoId)).toBe("confirmado");
    return { turno, paymentId };
  }

  const cancelaNegocio = (t: Tenant, turnoId: string, ahora: Date) =>
    cancelarTurno(
      appDb,
      { usuarioId: t.owner, negocioId: t.negocioId },
      { turnoId, ahora, quienCancela: "negocio" },
    );

  it("cancela el negocio: reembolso automático siempre, aun fuera de plazo", async () => {
    const t = await crearTenant();
    const { turno, paymentId } = await pagadoYReservado(t);
    // Una hora antes del turno: para un cliente ya no sería reembolsable.
    await cancelaNegocio(t, turno.id, min(local(LUNES, "10:00"), -60));
    expect(await pagoDeTurno(turno.id)).toMatchObject([
      { estado: "reembolso_pendiente", reembolso_motivo: "cancelado_negocio" },
    ]);

    await ejecutarReembolsos(deps());

    expect(await pagoDeTurno(turno.id)).toMatchObject([{ estado: "reembolsado" }]);
    expect(falso.reembolsos).toHaveLength(1);
    expect(falso.reembolsos[0]?.paymentId).toBe(paymentId);
  });

  it("la clave de idempotencia del reembolso es estable por pago (un reintento no duplica en MP)", async () => {
    const t = await crearTenant();
    const { turno } = await pagadoYReservado(t);
    await cancelaNegocio(t, turno.id, min(AHORA, 60));
    const claves: string[] = [];
    const original = proveedor.reembolsar;
    proveedor = {
      ...proveedor,
      reembolsar: (i) => {
        claves.push(i.idempotencyKey);
        return original(i);
      },
    };
    falso.fallarReembolsos(true);
    await ejecutarReembolsos(deps());
    await ejecutarReintentos(deps());
    falso.fallarReembolsos(false);
    await ejecutarReembolsos(deps());

    expect(claves).toHaveLength(2);
    expect(new Set(claves).size).toBe(1);
    expect(await pagoDeTurno(turno.id)).toMatchObject([
      { estado: "reembolsado", reembolso_intentos: 2 },
    ]);
  });

  it("un reembolso que falla se reintenta hasta 5 veces; después queda agotado, con alerta y sin más llamadas a MP", async () => {
    const t = await crearTenant();
    const { turno } = await pagadoYReservado(t);
    await cancelaNegocio(t, turno.id, min(AHORA, 60));
    let intentosMp = 0;
    const original = proveedor.reembolsar;
    proveedor = {
      ...proveedor,
      reembolsar: (i) => {
        intentosMp++;
        return original(i);
      },
    };
    falso.fallarReembolsos(true);

    for (let i = 1; i <= 5; i++) {
      const r = await ejecutarReembolsos(deps());
      expect(r).toMatchObject({ reembolsados: 0, fallidos: 1 });
      expect((await pagoDeTurno(turno.id))[0]).toMatchObject({
        estado: "reembolso_fallido",
        reembolso_intentos: i,
        ultimo_error: "mp_rechazado",
      });
      const reint = await ejecutarReintentos(deps());
      expect(reint.reintentados).toBe(i < 5 ? 1 : 0);
      expect(reint.agotados).toBe(i < 5 ? 0 : 1);
    }
    expect(intentosMp).toBe(5);
    expect(logs.filter((l) => l.evento === "pago.reembolso_agotado")).toHaveLength(1);

    // Agotado: no se pide nada más y la alerta no se repite en cada pasada.
    await ejecutarReembolsos(deps());
    await ejecutarReintentos(deps());
    await ejecutarReintentos(deps());
    expect(intentosMp).toBe(5);
    expect((await pagoDeTurno(turno.id))[0]).toMatchObject({
      estado: "reembolso_fallido",
      reembolso_intentos: 5,
    });
    const alertas = logs.filter((l) => l.evento === "pago.reembolso_agotado");
    expect(alertas).toHaveLength(1);
    expect(Object.keys(alertas[0]?.datos ?? {}).sort()).toEqual([
      "intentos",
      "negocioId",
      "pagoId",
    ]);
    expect(textoLogs()).not.toContain(CLIENTE.telefono);
    expect(textoLogs()).not.toContain(CLIENTE.nombre);
  });
});

describe("reembolso inmediato", () => {
  it("un pago tardío dispara el job de reembolsos sin esperar a la programación", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    const paymentId = await pagarEnMp(falso, t, turno.id, { fechaAprobacion: min(AHORA, 40) });
    reloj = min(AHORA, 41);
    const auto = crearSistemaPagos({
      conexion,
      nombreCola: `pagos-test-${randomUUID()}`,
      ...deps(),
      reintentos: { intentos: 3, esperaMs: 20 },
    });
    try {
      const eventoId = eventoIdDe(paymentId, "req-auto");
      await registrarWebhookEvento(workerDb, { proveedor: "mercadopago", eventoId, ahora: reloj });
      await auto.encolarEvento({ eventoId, paymentId, userId: t.mpUserId });
      expect(await esperarProcesado(eventoId)).toBe("tardio");

      const limite = Date.now() + 10_000;
      let estado = "";
      while (Date.now() < limite && estado !== "reembolsado") {
        estado = String((await pagoDeTurno(turno.id))[0]?.estado);
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(estado).toBe("reembolsado");
      expect(falso.reembolsos).toHaveLength(1);
    } finally {
      await auto.close({ limpiar: true });
    }
  });
});

describe("programación de jobs repetibles", () => {
  it("programar() deja vencer-pendientes, reembolsos y reintentar-reembolsos como repetibles e idempotentes", async () => {
    await sistema.programar();
    await sistema.programar();

    const schedulers = await sistema.queue.getJobSchedulers();
    const nombres = schedulers.map(({ name }) => name).sort();
    expect(nombres).toEqual(["reembolsos", "reintentar-reembolsos", "vencer-pendientes"]);
    expect(schedulers.find(({ name }) => name === "vencer-pendientes")?.every).toBe(60_000);
  });
});
