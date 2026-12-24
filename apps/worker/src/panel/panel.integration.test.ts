import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  crearProveedorFalso,
  crearSTTFalso,
  type ProveedorLLM,
  type ProveedorLLMFalso,
} from "@turnia/ai";
import { cifrarToken, encolarVerificacionCelular } from "@turnia/core";
import {
  asegurarUsuarioBot,
  cancelarTurno,
  confirmarCelular,
  confirmarPago,
  getDatabaseUrl,
  marcarMensajesAtendidos,
  negocioPorPhoneNumberId,
  pedirVerificacionCelular,
  registrarEstadoEntrega,
  registrarMensajeEntrante,
  reprogramarTurno,
  reservarConSena,
  schema,
} from "@turnia/db";
import { tolerateForcedTermination } from "@turnia/db/testing";
import { crearProveedorWhatsAppFalso, type ProveedorWhatsAppFalso } from "@turnia/whatsapp";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getRedisUrl } from "../config.js";
import { crearConexionRedis } from "../ejemplo.js";
import { createHealthServer } from "../health.js";
import { avisarProblemaMp } from "../pagos/tokens.js";
import { crearSistemaWhatsapp, type SistemaWhatsapp } from "../whatsapp/cola.js";
import type { DepsWhatsapp } from "../whatsapp/deps.js";
import { crearManejadoresWhatsapp, WA_WEBHOOK_PATH } from "../whatsapp/webhook.js";
import { alertarAlgoAndaMal, barrerAlertasInmediatas, barrerResumenes } from "./alertas.js";
import { ejecutarAutocompletar } from "./autocompletar.js";
import { barrerRecordatorios } from "./recordatorio.js";
import { enviarCodigoVerificacion } from "./verificacion.js";

// Fase 6 · T4 (S1, S3, S4, S6, S7, S8, S9): el panel y las alertas de punta a punta con Postgres y Redis reales y proveedores simulados.

const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/drizzle",
);
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const sufijo = randomUUID().replace(/-/g, "").slice(0, 16);
const appRole = `turnia_pn_app_${sufijo}`;
const workerRole = `turnia_pn_worker_${sufijo}`;
const rolePassword = randomBytes(24).toString("hex");
const CLAVE_WA = new Uint8Array(randomBytes(32));
const APP_SECRET = "app-secret-de-prueba";
const SECRETO = "secreto-de-prueba-del-codigo-0123456789";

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
const conexion = crearConexionRedis(getRedisUrl());
const q = async (text: string, params: unknown[] = []) =>
  (await adminDbPool.query(text, params)).rows as Record<string, unknown>[];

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

const BA = "America/Argentina/Buenos_Aires";
const NY = "America/New_York";
const local = (fecha: string, hora: string) => new Date(`${fecha}T${hora}:00-03:00`);
const AHORA = local("2030-01-06", "12:00");
const LUNES = "2030-01-07";
const min = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const H = 3_600_000;
const TEL_A = "+5491155550001";
const TEL_B = "+5491155550002";
const TEL_DUENO = "+5491100000099";
const sinMas = (t: string) => t.replace(/^\+/, "");

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
  profesional: string;
  corte: string;
  phoneNumberId: string;
}

async function crearTenant(zona = BA): Promise<Tenant> {
  const owner = randomUUID();
  const staff = randomUUID();
  const negocioId = randomUUID();
  const profesional = randomUUID();
  const corte = randomUUID();
  const phoneNumberId = String(Math.floor(Math.random() * 1e12) + 1e12);
  await q("insert into usuario (id, email) values ($1, $2), ($3, $4)", [
    owner,
    `owner-${owner}@turnia.test`,
    staff,
    `staff-${staff}@turnia.test`,
  ]);
  await q("insert into negocio (id, nombre, rubro) values ($1, 'Barbería Don Pedro', 'barbería')", [
    negocioId,
  ]);
  await q(
    "insert into membresia (usuario_id, negocio_id, rol) values ($1, $3, 'owner'), ($2, $3, 'staff')",
    [owner, staff, negocioId],
  );
  await q(
    `insert into config_turnos (negocio_id, zona_horaria, sena_tipo, sena_valor, sena_reembolsable_hasta_horas)
     values ($1, $2, 'fija', 3000, 24)`,
    [negocioId, zona],
  );
  await q("insert into profesional (id, negocio_id, nombre, clave) values ($1, $2, 'Ana', 'ana')", [
    profesional,
    negocioId,
  ]);
  await q(
    `insert into servicio (id, negocio_id, nombre, clave, duracion_min, precio, margen_min, sena_tipo)
     values ($1, $2, 'Corte', 'corte', 30, 7000, 0, 'heredar')`,
    [corte, negocioId],
  );
  await q(
    "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
    [negocioId, profesional, corte],
  );
  for (const dia of [0, 1, 2, 3, 4, 5, 6]) {
    await q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '09:00', '20:00')",
      [negocioId, dia],
    );
  }
  await q(
    `insert into wa_cuenta (negocio_id, phone_number_id, waba_id, display_phone, access_token_cifrado)
     values ($1, $2, '999', '+54 9 11 5555-0000', $3)`,
    [negocioId, phoneNumberId, cifrarToken("token-de-wa-del-negocio", CLAVE_WA)],
  );
  return { negocioId, owner, staff, profesional, corte, phoneNumberId };
}

/** Preferencias de alertas del negocio; por defecto celular verificado y todo lo que la fase pide encendido. */
async function alertas(
  t: Tenant,
  o: {
    verificado?: boolean;
    celular?: string;
    sena?: boolean;
    cancelado?: boolean;
    diario?: boolean;
    diarioHora?: number;
    semanal?: boolean;
    semanalDia?: number;
    semanalHora?: number;
    algoMal?: boolean;
    recordatorioHora?: number;
  } = {},
) {
  await q(
    `insert into alertas_negocio (negocio_id, celular_dueno, celular_verificado_at, sena_recibida, turno_cancelado,
       resumen_diario, resumen_diario_hora, resumen_semanal, resumen_semanal_dia, resumen_semanal_hora, algo_anda_mal, recordatorio_hora)
     values ($1, $2, case when $3 then now() end, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      t.negocioId,
      o.celular ?? TEL_DUENO,
      o.verificado ?? true,
      o.sena ?? true,
      o.cancelado ?? true,
      o.diario ?? true,
      o.diarioHora ?? 8,
      o.semanal ?? false,
      o.semanalDia ?? 1,
      o.semanalHora ?? 9,
      o.algoMal ?? true,
      o.recordatorioHora ?? 10,
    ],
  );
}

// ---------------------------------------------------------------------------
// Sistema bajo prueba
// ---------------------------------------------------------------------------

let reloj = AHORA;
let logs: { evento: string; datos: Record<string, unknown> }[] = [];
let wa: ProveedorWhatsAppFalso;
let llm: ProveedorLLMFalso;
let sistema: SistemaWhatsapp;
let deps: DepsWhatsapp;
let base: string;
let cerrarServidor: () => Promise<void>;
let incidentes: { negocioId: string; motivo: string }[];

const log = (evento: string, datos: Record<string, unknown> = {}) => {
  logs.push({ evento, datos });
};
const textoLogs = () => JSON.stringify(logs);

beforeEach(async () => {
  // Cada test arranca sin alertas ni avisos de otros: los barridos recorren a TODOS los negocios de la base.
  await q("delete from notificacion_enviada");
  await q("delete from confirmacion_turno");
  await q("delete from alertas_negocio");
  await q("delete from mensaje");
  await q("delete from pago");
  await q("delete from turno");
  reloj = AHORA;
  logs = [];
  incidentes = [];
  wa = crearProveedorWhatsAppFalso();
  llm = crearProveedorFalso();
  deps = {
    db: workerDb,
    dbApp: appDb,
    redis: conexion,
    wa,
    llm,
    stt: crearSTTFalso("hola"),
    clave: CLAVE_WA,
    ahora: () => reloj,
    log,
    plantillas: {
      idioma: "es_AR",
      recordatorio: "recordatorio_turno",
      verificacion: "codigo_verificacion",
      alertaSena: "alerta_sena",
      alertaCancelado: "alerta_cancelado",
      alertaAlgoMal: "alerta_algo_mal",
      alertaResumenDiario: "alerta_resumen_diario",
      alertaResumenSemanal: "alerta_resumen_semanal",
    },
    audioMaxBytes: 64 * 1024,
    limites: { porConversacionHora: 100, porNegocioHora: 1000 },
    esperaLinkMs: 100,
    plazoIaMs: 5000,
    secretoCodigo: SECRETO,
    panel: {
      recordatoriosMs: 60_000,
      alertasMs: 60_000,
      resumenesMs: 60_000,
      autocompletarMs: 60_000,
      ventanaEventosMs: 60 * 60_000,
      maxDuenoHora: 50,
      maxRecordatoriosBarrido: 200,
      loteAutocompletar: 2,
    },
    incidente: async (p) => {
      incidentes.push({ negocioId: p.negocioId, motivo: p.motivo });
    },
    encolarLinkSena: async () => {},
    encolarAvisoLink: async () => {},
  };
  sistema = crearSistemaWhatsapp({
    conexion,
    nombreCola: `panel-test-${randomUUID()}`,
    deps,
    reintentos: { intentos: 3, esperaMs: 20 },
    esperaCandadoMs: 30,
    candadoTtlMs: 300,
    barridoMs: 60_000,
  });
  const manejadores = crearManejadoresWhatsapp({
    appSecret: APP_SECRET,
    verifyToken: "verify",
    ahora: () => reloj,
    negocioDe: (id) => negocioPorPhoneNumberId(workerDb, id),
    registrarEntrante: (i) => registrarMensajeEntrante(workerDb, i),
    marcarAtendidos: (i) => marcarMensajesAtendidos(workerDb, i),
    registrarEstado: (i) => registrarEstadoEntrega(workerDb, i),
    encolar: (p) => sistema.encolarAtender(p),
    encolarRespuestaBoton: (p) => sistema.encolarRespuestaRecordatorio(p),
    log,
  });
  const server = createHealthServer({ checkRedis: async () => {}, whatsapp: manejadores });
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function esperar<T>(f: () => Promise<T | false | undefined>, ms = 10_000): Promise<T> {
  const limite = Date.now() + ms;
  while (Date.now() < limite) {
    const r = await f();
    if (r) return r;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`no ocurrió a tiempo: ${textoLogs()}`);
}

const plantillasEnviadas = (nombre?: string) =>
  wa.outbox.flatMap((e) => (e.tipo === "plantilla" && (!nombre || e.nombre === nombre) ? [e] : []));
const textosEnviados = () => wa.outbox.flatMap((e) => (e.tipo === "texto" ? [e] : []));
const parametrosDe = (e: { componentes: { type: string; parameters: unknown[] }[] }) =>
  (e.componentes.find((c) => c.type === "body")?.parameters ?? []) as { text: string }[];

/** Un cliente con su conversación (escribió una vez, hace 3 días: la ventana de 24 h está cerrada). */
async function cliente(t: Tenant, telefono = TEL_A, nombre = "Cecilia") {
  const r = await registrarMensajeEntrante(workerDb, {
    negocioId: t.negocioId,
    telefono,
    nombre,
    waMessageId: `wamid.${randomUUID()}`,
    tipo: "texto",
    contenido: "hola",
    ahora: new Date(AHORA.getTime() - 72 * H),
  });
  await marcarMensajesAtendidos(workerDb, {
    conversacionId: r.conversacionId,
    mensajeIds: [r.mensajeId],
    ahora: AHORA,
  });
  return { clienteId: r.clienteId, conversacionId: r.conversacionId, telefono };
}

/** Turno `reservado` insertado con SQL (para fijar `created_at`: «se reservó después del momento del recordatorio»). */
async function turnoDirecto(
  t: Tenant,
  clienteId: string | null,
  inicio: Date,
  o: { creadoAt?: Date; estado?: string; profesional?: string } = {},
): Promise<string> {
  const id = randomUUID();
  await q(
    `insert into turno (id, negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin,
                        ocupado_hasta, precio, sena_monto, estado, cancelado_at, cliente_id, created_at)
     values ($1, $2, $3, $4, 'Cecilia', '+5491155550000', $5, $6, $6, 7000, 0, $7::text::turno_estado,
             case when $7::text = 'cancelado' then $5::timestamptz end, $8, coalesce($9::timestamptz, now()))`,
    [
      id,
      t.negocioId,
      o.profesional ?? t.profesional,
      t.corte,
      inicio,
      min(inicio, 30),
      o.estado ?? "reservado",
      clienteId,
      o.creadoAt ?? null,
    ],
  );
  return id;
}

/** Un turno con seña pagada, como en producción: reserva con seña + `confirmarPago`. */
async function turnoPagado(t: Tenant, clienteId: string, inicio: Date, telefono = TEL_A) {
  const usuarioId = await asegurarUsuarioBot(workerDb, t.negocioId);
  const ctx = { usuarioId, negocioId: t.negocioId };
  const r = await reservarConSena(appDb, ctx, {
    servicioId: t.corte,
    profesionalId: t.profesional,
    inicio,
    cliente: { nombre: "Cecilia", telefono },
    clienteId,
    ahora: reloj,
  });
  await confirmarPago(workerDb, {
    negocioId: t.negocioId,
    turnoId: r.turno.id,
    mpPaymentId: `mp-${randomUUID()}`,
    monto: 3000,
    ahora: min(reloj, 1),
  });
  return { turnoId: r.turno.id, ctx };
}

const notificaciones = (t: Tenant, tipo: string) =>
  q("select clave from notificacion_enviada where negocio_id = $1 and tipo = $2 order by clave", [
    t.negocioId,
    tipo,
  ]);

// ---------------------------------------------------------------------------
// 1. Código de verificación del celular (S6)
// ---------------------------------------------------------------------------

describe("enviar-codigo-verificacion-celular (S6)", () => {
  const ctxOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });

  async function pedido(t: Tenant): Promise<string> {
    await q(
      "insert into alertas_negocio (negocio_id, celular_dueno) values ($1, $2) on conflict (negocio_id) do update set celular_dueno = excluded.celular_dueno",
      [t.negocioId, TEL_DUENO],
    );
    const r = await pedirVerificacionCelular(appDb, ctxOwner(t), { secreto: SECRETO });
    return r.pedidoId;
  }
  const codigoEnviado = () => {
    const e = plantillasEnviadas("codigo_verificacion")[0];
    return parametrosDe(e as never)[0]?.text ?? "";
  };

  it("por la cola: genera el código, guarda solo su HMAC, lo manda al celular del dueño desde el WhatsApp del negocio y el dueño lo confirma", async () => {
    const t = await crearTenant();
    const pedidoId = await pedido(t);
    await encolarVerificacionCelular(sistema.queue, { negocioId: t.negocioId, pedidoId });
    await esperar(async () => plantillasEnviadas().length > 0);
    const [envio] = plantillasEnviadas("codigo_verificacion");
    expect(envio).toMatchObject({
      phoneNumberId: t.phoneNumberId,
      para: sinMas(TEL_DUENO),
      idioma: "es_AR",
    });
    const codigo = codigoEnviado();
    expect(codigo).toMatch(/^\d{6}$/);
    // La base guarda solo un HMAC de 64 hex (no el código ni nada que lo contenga); la clave del envío es el pedido.
    const [fila] = await q("select codigo_hash from alertas_negocio where negocio_id = $1", [
      t.negocioId,
    ]);
    expect(fila?.codigo_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(String(fila?.codigo_hash)).not.toContain(codigo);
    expect((await notificaciones(t, "verificacion")).map((n) => n.clave)).toEqual([pedidoId]);
    // El código nunca está en los logs ni en lo que quedó en Redis (datos y resultado del job).
    expect(textoLogs()).not.toContain(codigo);
    expect(textoLogs()).not.toContain(sinMas(TEL_DUENO));
    const jobs = await sistema.queue.getJobs(["completed", "waiting", "active", "failed"]);
    expect(JSON.stringify(jobs.map((j) => [j.data, j.returnvalue, j.failedReason]))).not.toContain(
      codigo,
    );
    // Con ese código el dueño verifica su celular (el mismo secreto en la web).
    await expect(
      confirmarCelular(appDb, ctxOwner(t), codigo, { secreto: SECRETO }),
    ).resolves.toMatchObject({
      celularVerificadoAt: expect.any(Date),
    });
  });

  it("es idempotente: el mismo pedido dos veces o en paralelo manda UN solo código (un reintento no genera otro)", async () => {
    const t = await crearTenant();
    const pedidoId = await pedido(t);
    const payload = { negocioId: t.negocioId, pedidoId };
    const r = await Promise.all([1, 2, 3, 4, 5].map(() => enviarCodigoVerificacion(deps, payload)));
    expect(r.filter((x) => x === "enviado")).toHaveLength(1);
    expect(r.filter((x) => x === "ya_generado" || x === "omitido")).toHaveLength(4);
    expect(await enviarCodigoVerificacion(deps, payload)).toBe("ya_generado");
    expect(plantillasEnviadas("codigo_verificacion")).toHaveLength(1);
    expect(await notificaciones(t, "verificacion")).toHaveLength(1);
  });

  it("un pedido que ya no rige (otro más nuevo, o el celular ya verificado) no manda nada", async () => {
    const t = await crearTenant();
    const viejo = await pedido(t);
    await q(
      "update alertas_negocio set codigo_pedido_at = now() - interval '2 minutes' where negocio_id = $1",
      [t.negocioId],
    );
    await pedirVerificacionCelular(appDb, ctxOwner(t), { secreto: SECRETO });
    expect(await enviarCodigoVerificacion(deps, { negocioId: t.negocioId, pedidoId: viejo })).toBe(
      "no_vigente",
    );
    await q("update alertas_negocio set celular_verificado_at = now() where negocio_id = $1", [
      t.negocioId,
    ]);
    expect(await enviarCodigoVerificacion(deps, { negocioId: t.negocioId, pedidoId: viejo })).toBe(
      "no_vigente",
    );
    expect(
      await enviarCodigoVerificacion(deps, { negocioId: randomUUID(), pedidoId: randomUUID() }),
    ).toBe("no_vigente");
    expect(wa.outbox).toHaveLength(0);
  });

  it("producción sin ALERTAS_CODIGO_SECRET falla cerrado (secreto_faltante) sin tocar la base ni mandar nada; el job deja solo el código corto", async () => {
    const t = await crearTenant();
    const pedidoId = await pedido(t);
    delete (deps as { secretoCodigo?: string }).secretoCodigo;
    const entorno = { NODE_ENV: process.env.NODE_ENV, secreto: process.env.ALERTAS_CODIGO_SECRET };
    process.env.NODE_ENV = "production";
    delete process.env.ALERTAS_CODIGO_SECRET;
    try {
      await expect(
        enviarCodigoVerificacion(deps, { negocioId: t.negocioId, pedidoId }),
      ).rejects.toMatchObject({
        codigo: "secreto_faltante",
      });
      const job = await sistema.queue.add(
        "enviar-codigo-verificacion-celular",
        { negocioId: t.negocioId, pedidoId },
        { attempts: 1 },
      );
      await esperar(async () => (await job.getState()) === "failed");
      expect((await sistema.queue.getJob(job.id as string))?.failedReason).toBe("secreto_faltante");
    } finally {
      process.env.NODE_ENV = entorno.NODE_ENV;
      if (entorno.secreto !== undefined) process.env.ALERTAS_CODIGO_SECRET = entorno.secreto;
    }
    expect(wa.outbox).toHaveLength(0);
    expect(
      (await q("select codigo_hash from alertas_negocio where negocio_id = $1", [t.negocioId]))[0]
        ?.codigo_hash,
    ).toBeNull();
  });

  it("sin plantilla aprobada y con la ventana cerrada no genera ningún código (el pedido sigue vigente); con la ventana abierta va como texto", async () => {
    const t = await crearTenant();
    const pedidoId = await pedido(t);
    const { verificacion: _v, ...sin } = deps.plantillas;
    deps.plantillas = sin;
    expect(await enviarCodigoVerificacion(deps, { negocioId: t.negocioId, pedidoId })).toBe(
      "sin_plantilla",
    );
    expect(
      (await q("select codigo_hash from alertas_negocio where negocio_id = $1", [t.negocioId]))[0]
        ?.codigo_hash,
    ).toBeNull();
    // El dueño le escribió al número del negocio hace un rato: ventana abierta, texto libre.
    await registrarMensajeEntrante(workerDb, {
      negocioId: t.negocioId,
      telefono: TEL_DUENO,
      waMessageId: `wamid.${randomUUID()}`,
      tipo: "texto",
      contenido: "hola",
      ahora: min(AHORA, -10),
    });
    expect(await enviarCodigoVerificacion(deps, { negocioId: t.negocioId, pedidoId })).toBe(
      "enviado",
    );
    expect(plantillasEnviadas()).toHaveLength(0);
    const [texto] = textosEnviados();
    expect(texto?.para).toBe(sinMas(TEL_DUENO));
    expect(texto?.texto).toMatch(/\b\d{6}\b/);
    // No quedó como mensaje de ninguna conversación de cliente.
    expect(
      await q("select 1 from mensaje where direccion = 'saliente' and negocio_id = $1", [
        t.negocioId,
      ]),
    ).toHaveLength(0);
  });

  it("si WhatsApp rechaza el envío no se reintenta (podría duplicar) y nada sensible llega al log", async () => {
    const t = await crearTenant();
    const pedidoId = await pedido(t);
    wa.fallarCon("red");
    expect(await enviarCodigoVerificacion(deps, { negocioId: t.negocioId, pedidoId })).toBe(
      "fallido",
    );
    wa.fallarCon(null);
    expect(await enviarCodigoVerificacion(deps, { negocioId: t.negocioId, pedidoId })).toBe(
      "ya_generado",
    );
    expect(wa.outbox).toHaveLength(0);
    expect(textoLogs()).toContain('"codigo":"red"');
    expect(textoLogs()).not.toContain(sinMas(TEL_DUENO));
  });
});

// ---------------------------------------------------------------------------
// 2. Recordatorio del día anterior (S4, S8)
// ---------------------------------------------------------------------------

describe("recordatorio del día anterior (S4, S8)", () => {
  // El turno del lunes 15:00 (BA): su recordatorio toca el domingo 2030-01-06 a las 10:00 (BA) = 13:00Z.
  const MOMENTO = local("2030-01-06", "10:00");
  const TURNO = local(LUNES, "15:00");

  it("a la hora local configurada manda la plantilla con los botones Confirmo / Cancelar y la deja en la conversación; antes no", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const turnoId = await turnoDirecto(t, c.clienteId, TURNO, {
      creadoAt: min(MOMENTO, -3 * 24 * 60),
    });
    reloj = min(MOMENTO, -1);
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 0, descartados: 1 });
    expect(wa.outbox).toHaveLength(0);
    reloj = MOMENTO;
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 1 });
    const [e] = plantillasEnviadas("recordatorio_turno");
    expect(e).toMatchObject({
      phoneNumberId: t.phoneNumberId,
      para: sinMas(TEL_A),
      idioma: "es_AR",
    });
    expect(parametrosDe(e as never).map((p) => p.text)).toEqual([
      "Corte",
      "lunes 15:00",
      "Barbería Don Pedro",
    ]);
    expect(e?.componentes.filter((x) => x.type === "button")).toEqual([
      {
        type: "button",
        sub_type: "quick_reply",
        index: "0",
        parameters: [{ type: "payload", payload: `rec:c:${turnoId}` }],
      },
      {
        type: "button",
        sub_type: "quick_reply",
        index: "1",
        parameters: [{ type: "payload", payload: `rec:x:${turnoId}` }],
      },
    ]);
    const [m] = await q(
      "select autor, tipo, estado_envio, clave_envio, contenido from mensaje where conversacion_id = $1 and direccion = 'saliente'",
      [c.conversacionId],
    );
    expect(m).toMatchObject({
      autor: "sistema",
      tipo: "plantilla",
      estado_envio: "enviado",
      clave_envio: `recordatorio-${turnoId}`,
    });
    expect(await notificaciones(t, "recordatorio")).toEqual([{ clave: turnoId }]);
    // Otra pasada (o dos minutos más tarde): nada más.
    reloj = min(MOMENTO, 2);
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 0 });
    expect(plantillasEnviadas()).toHaveLength(1);
    expect(textoLogs()).not.toContain(sinMas(TEL_A));
    expect(textoLogs()).not.toContain("Cecilia");
  });

  it("usa la hora de recordatorio del negocio (alertas_negocio.recordatorio_hora)", async () => {
    const t = await crearTenant();
    await alertas(t, { recordatorioHora: 18 });
    const c = await cliente(t);
    await turnoDirecto(t, c.clienteId, TURNO, { creadoAt: min(MOMENTO, -3 * 24 * 60) });
    reloj = local("2030-01-06", "17:59");
    expect((await barrerRecordatorios(deps)).enviados).toBe(0);
    reloj = local("2030-01-06", "18:00");
    expect((await barrerRecordatorios(deps)).enviados).toBe(1);
  });

  it("en una zona con horario de verano toca a las 10:00 locales (Nueva York, el día en que cambia la hora)", async () => {
    const t = await crearTenant(NY);
    const c = await cliente(t);
    // El domingo 2030-03-10 a las 02:00 se adelanta el reloj en Nueva York: las 10:00 de ese día son 14:00Z (UTC-4), no 15:00Z.
    const turno = new Date("2030-03-11T19:00:00Z"); // lunes 15:00 EDT
    await turnoDirecto(t, c.clienteId, turno, { creadoAt: new Date("2030-03-01T12:00:00Z") });
    reloj = new Date("2030-03-10T13:59:00Z");
    expect((await barrerRecordatorios(deps)).enviados).toBe(0);
    reloj = new Date("2030-03-10T14:00:00Z");
    expect((await barrerRecordatorios(deps)).enviados).toBe(1);
    expect(parametrosDe(plantillasEnviadas()[0] as never)[1]?.text).toBe("lunes 15:00");
  });

  it("no se manda si el turno se reservó después del momento del recordatorio (el cliente acaba de recibir la confirmación)", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    await turnoDirecto(t, c.clienteId, TURNO, { creadoAt: min(MOMENTO, 120) }); // reservado el domingo 12:00
    reloj = min(MOMENTO, 150);
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 0, descartados: 1 });
    expect(wa.outbox).toHaveLength(0);
    expect(await notificaciones(t, "recordatorio")).toHaveLength(0);
  });

  it("atrasado: con el worker caído sale hasta 3 h antes del turno; después ya no", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    await turnoDirecto(t, c.clienteId, TURNO, { creadoAt: min(MOMENTO, -3 * 24 * 60) });
    reloj = min(TURNO, -181);
    expect((await barrerRecordatorios(deps)).enviados).toBe(1);
    const t2 = await crearTenant();
    const c2 = await cliente(t2, TEL_B);
    await turnoDirecto(t2, c2.clienteId, TURNO, { creadoAt: min(MOMENTO, -3 * 24 * 60) });
    reloj = min(TURNO, -179);
    expect((await barrerRecordatorios(deps)).enviados).toBe(0);
  });

  it("solo turnos reservados con cliente: cancelados, pendientes de seña y empezados no reciben recordatorio", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const viejo = min(MOMENTO, -3 * 24 * 60);
    await turnoDirecto(t, c.clienteId, TURNO, { creadoAt: viejo, estado: "cancelado" });
    await turnoDirecto(t, null, min(TURNO, 60), { creadoAt: viejo });
    reloj = MOMENTO;
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 0 });
    expect(wa.outbox).toHaveLength(0);
  });

  it("varios barridos a la vez (varios workers) mandan UN solo recordatorio y reclaman una sola vez", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const turnoId = await turnoDirecto(t, c.clienteId, TURNO, {
      creadoAt: min(MOMENTO, -3 * 24 * 60),
    });
    reloj = MOMENTO;
    const r = await Promise.all([1, 2, 3, 4, 5, 6].map(() => barrerRecordatorios(deps)));
    expect(r.reduce((n, x) => n + x.enviados, 0)).toBe(1);
    expect(plantillasEnviadas()).toHaveLength(1);
    expect(await notificaciones(t, "recordatorio")).toEqual([{ clave: turnoId }]);
    expect(
      await q("select 1 from mensaje where conversacion_id = $1 and direccion = 'saliente'", [
        c.conversacionId,
      ]),
    ).toHaveLength(1);
  });

  it("sin plantilla configurada no manda ni reclama nada (cuando se configure, sale)", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    await turnoDirecto(t, c.clienteId, TURNO, { creadoAt: min(MOMENTO, -3 * 24 * 60) });
    reloj = MOMENTO;
    const { recordatorio: _r, ...sin } = deps.plantillas;
    deps.plantillas = sin;
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 0, sinPlantilla: true });
    expect(await notificaciones(t, "recordatorio")).toHaveLength(0);
    deps.plantillas = { ...sin, recordatorio: "recordatorio_turno" };
    expect((await barrerRecordatorios(deps)).enviados).toBe(1);
  });

  it("un cliente cargado a mano (sin conversación) también lo recibe: se crea su conversación", async () => {
    const t = await crearTenant();
    const [cl] = await q(
      "insert into cliente (negocio_id, telefono, nombre) values ($1, $2, 'Beto') returning id",
      [t.negocioId, TEL_B],
    );
    await turnoDirecto(t, cl?.id as string, TURNO, { creadoAt: min(MOMENTO, -3 * 24 * 60) });
    reloj = MOMENTO;
    expect((await barrerRecordatorios(deps)).enviados).toBe(1);
    expect(plantillasEnviadas()[0]?.para).toBe(sinMas(TEL_B));
    expect(await q("select 1 from conversacion where cliente_id = $1", [cl?.id])).toHaveLength(1);
  });

  it("un fallo de WhatsApp no se reintenta (a lo sumo una vez): el mensaje queda fallido y los barridos siguientes no lo repiten", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    await turnoDirecto(t, c.clienteId, TURNO, { creadoAt: min(MOMENTO, -3 * 24 * 60) });
    reloj = MOMENTO;
    wa.fallarCon("red");
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 0, fallidos: 1 });
    wa.fallarCon(null);
    reloj = min(MOMENTO, 5);
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 0 });
    expect(wa.outbox).toHaveLength(0);
    expect(
      (
        await q(
          "select estado_envio from mensaje where conversacion_id = $1 and direccion = 'saliente'",
          [c.conversacionId],
        )
      )[0]?.estado_envio,
    ).toBe("fallido");
    expect(textoLogs()).toContain('"codigo":"red"');
  });

  it("aísla negocios: cada recordatorio sale del número de SU negocio al cliente de SU negocio", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const ca = await cliente(a, TEL_A);
    const cb = await cliente(b, TEL_B);
    await turnoDirecto(a, ca.clienteId, TURNO, { creadoAt: min(MOMENTO, -3 * 24 * 60) });
    await turnoDirecto(b, cb.clienteId, TURNO, { creadoAt: min(MOMENTO, -3 * 24 * 60) });
    reloj = MOMENTO;
    await barrerRecordatorios(deps);
    const salidas = plantillasEnviadas().map((e) => [e.phoneNumberId, e.para]);
    expect(salidas).toHaveLength(2);
    expect(salidas).toContainEqual([a.phoneNumberId, sinMas(TEL_A)]);
    expect(salidas).toContainEqual([b.phoneNumberId, sinMas(TEL_B)]);
  });
});

// ---------------------------------------------------------------------------
// 3. Respuesta a los botones del recordatorio (S8)
// ---------------------------------------------------------------------------

describe("botones Confirmo / Cancelar (S8)", () => {
  /** Cuerpo de webhook de Meta de un toque en un botón de respuesta rápida de la plantilla (`type: "button"`). */
  function cuerpoBoton(
    t: Tenant,
    de: string,
    payload: string,
    texto: string,
    o: { id?: string; interactive?: boolean } = {},
  ) {
    const id = o.id ?? `wamid.${randomUUID()}`;
    const mensaje = o.interactive
      ? {
          type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: payload, title: texto } },
        }
      : { type: "button", button: { payload, text: texto } };
    return {
      id,
      cuerpo: JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "falso-waba",
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: { display_phone_number: "0", phone_number_id: t.phoneNumberId },
                  contacts: [{ wa_id: sinMas(de), profile: { name: "Cecilia" } }],
                  messages: [
                    {
                      from: sinMas(de),
                      id,
                      timestamp: String(Math.floor(reloj.getTime() / 1000)),
                      ...mensaje,
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    };
  }
  async function tocar(cuerpo: string) {
    const firma = `sha256=${createHmac("sha256", APP_SECRET).update(cuerpo).digest("hex")}`;
    return fetch(`${base}${WA_WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": firma },
      body: cuerpo,
    });
  }
  const respuestas = (conversacionId: string) =>
    q(
      "select autor, tipo, contenido, estado_envio, clave_envio from mensaje where conversacion_id = $1 and direccion = 'saliente' order by orden",
      [conversacionId],
    );
  const estadoTurno = async (id: string) =>
    (await q("select estado from turno where id = $1", [id]))[0]?.estado;

  it("Confirmo: registra la confirmación del turno del cliente y le contesta; el bot (modelo) no interviene y la entrega repetida no duplica nada", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const turnoId = await turnoDirecto(t, c.clienteId, local(LUNES, "15:00"));
    const { id, cuerpo } = cuerpoBoton(t, TEL_A, `rec:c:${turnoId}`, "Confirmo");
    expect((await tocar(cuerpo)).status).toBe(200);
    expect((await tocar(cuerpo)).status).toBe(200);
    await esperar(async () => textosEnviados().length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(await q("select 1 from confirmacion_turno where turno_id = $1", [turnoId])).toHaveLength(
      1,
    );
    expect(textosEnviados().map((e) => e.texto)).toEqual([
      "¡Gracias por confirmar! Te esperamos lunes 15:00.",
    ]);
    // Quedó en la conversación como «Confirmo», ya atendido, y la respuesta es un aviso del sistema.
    const [entrante] = await q(
      "select contenido, tipo, atendido_at, wa_message_id from mensaje where conversacion_id = $1 and direccion = 'entrante' and wa_message_id = $2",
      [c.conversacionId, id],
    );
    expect(entrante).toMatchObject({ contenido: "Confirmo", tipo: "texto" });
    expect(entrante?.atendido_at).not.toBeNull();
    expect(
      (await respuestas(c.conversacionId)).map((r) => [r.autor, r.tipo, r.estado_envio]),
    ).toEqual([["sistema", "texto", "enviado"]]);
    expect(llm.solicitudes).toHaveLength(0);
  });

  it("Confirmo con un turno ya empezado, cancelado o de OTRO cliente: no registra nada y no revela de quién es", async () => {
    const t = await crearTenant();
    const a = await cliente(t, TEL_A);
    const b = await cliente(t, TEL_B, "Beto");
    const empezado = await turnoDirecto(t, a.clienteId, min(AHORA, -10));
    const cancelado = await turnoDirecto(t, a.clienteId, local(LUNES, "11:00"), {
      estado: "cancelado",
    });
    const deB = await turnoDirecto(t, b.clienteId, local(LUNES, "12:00"));
    for (const turnoId of [empezado, cancelado, deB]) {
      // A toca el botón de cada uno (el de B, el cancelado y el empezado).
      expect(
        (await tocar(cuerpoBoton(t, TEL_A, `rec:c:${turnoId}`, "Confirmo").cuerpo)).status,
      ).toBe(200);
    }
    await esperar(async () => textosEnviados().length === 3);
    expect(await q("select 1 from confirmacion_turno")).toHaveLength(0);
    expect(
      textosEnviados()
        .map((e) => e.texto)
        .sort(),
    ).toEqual([
      "Ese turno ya empezó.",
      "Ese turno ya no está vigente.",
      "No encontré ese turno. Si necesitás algo, escribinos por acá.",
    ]);
    expect(
      await q("select 1 from mensaje where conversacion_id = $1 and direccion = 'saliente'", [
        b.conversacionId,
      ]),
    ).toHaveLength(0);
  });

  it("Cancelar con seña y más de 24 h de anticipación: cancela como el cliente y avisa que se devuelve la seña", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const { turnoId } = await turnoPagado(t, c.clienteId, local(LUNES, "15:00"));
    expect((await tocar(cuerpoBoton(t, TEL_A, `rec:x:${turnoId}`, "Cancelar").cuerpo)).status).toBe(
      200,
    );
    await esperar(async () => textosEnviados().length > 0);
    expect(textosEnviados()[0]?.texto).toBe(
      "Listo, cancelé tu turno de Corte (lunes 15:00). Te devolvemos la seña de $3.000.",
    );
    expect(await estadoTurno(turnoId)).toBe("cancelado");
    expect(
      (
        await q("select cancelado_por, cancelado_estado_previo from turno where id = $1", [turnoId])
      )[0],
    ).toMatchObject({
      cancelado_por: "cliente",
      cancelado_estado_previo: "reservado",
    });
    expect(
      (await q("select estado, reembolso_motivo from pago where turno_id = $1", [turnoId]))[0],
    ).toMatchObject({
      estado: "reembolso_pendiente",
      reembolso_motivo: "cancelado_cliente",
    });
  });

  it("Cancelar dentro del plazo sin reembolso: la seña queda en el negocio y se le dice", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const { turnoId } = await turnoPagado(t, c.clienteId, local(LUNES, "15:00"));
    reloj = local("2030-01-07", "09:00"); // faltan 6 h < 24 h
    await tocar(cuerpoBoton(t, TEL_A, `rec:x:${turnoId}`, "Cancelar").cuerpo);
    await esperar(async () => textosEnviados().length > 0);
    expect(textosEnviados()[0]?.texto).toBe(
      "Listo, cancelé tu turno de Corte (lunes 15:00). Como faltaban menos de 24 horas para el turno, la seña de $3.000 no se devuelve.",
    );
    expect((await q("select estado from pago where turno_id = $1", [turnoId]))[0]?.estado).toBe(
      "aprobado",
    );
  });

  it("Cancelar sin seña: cancela y no habla de plata", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const turnoId = await turnoDirecto(t, c.clienteId, local(LUNES, "15:00"));
    await tocar(cuerpoBoton(t, TEL_A, `rec:x:${turnoId}`, "Cancelar").cuerpo);
    await esperar(async () => textosEnviados().length > 0);
    expect(textosEnviados()[0]?.texto).toBe("Listo, cancelé tu turno de Corte (lunes 15:00).");
    expect(await estadoTurno(turnoId)).toBe("cancelado");
  });

  it("Cancelar el turno de OTRO cliente (payload copiado), de otro negocio o empezado: no se cancela nada", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    const a = await cliente(t, TEL_A);
    const b = await cliente(t, TEL_B, "Beto");
    const x = await cliente(otro, TEL_B, "X");
    const deB = await turnoDirecto(t, b.clienteId, local(LUNES, "12:00"));
    const deOtroNegocio = await turnoDirecto(otro, x.clienteId, local(LUNES, "12:00"));
    const empezado = await turnoDirecto(t, a.clienteId, min(AHORA, -10));
    for (const turnoId of [deB, deOtroNegocio, empezado]) {
      expect(
        (await tocar(cuerpoBoton(t, TEL_A, `rec:x:${turnoId}`, "Cancelar").cuerpo)).status,
      ).toBe(200);
    }
    await esperar(async () => textosEnviados().length === 3);
    expect(
      textosEnviados().every(
        (e) => e.texto === "No encontré ese turno. Si necesitás algo, escribinos por acá.",
      ),
    ).toBe(true);
    for (const id of [deB, deOtroNegocio, empezado])
      expect(await estadoTurno(id)).toBe("reservado");
  });

  it("tocar «Cancelar» dos veces (dos entregas distintas) cancela una vez y la segunda dice que ya estaba cancelado", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const turnoId = await turnoDirecto(t, c.clienteId, local(LUNES, "15:00"));
    await tocar(cuerpoBoton(t, TEL_A, `rec:x:${turnoId}`, "Cancelar").cuerpo);
    await esperar(async () => textosEnviados().length === 1);
    await tocar(cuerpoBoton(t, TEL_A, `rec:x:${turnoId}`, "Cancelar").cuerpo);
    await esperar(async () => textosEnviados().length === 2);
    expect(textosEnviados()[1]?.texto).toBe("Tu turno ya estaba cancelado.");
    expect(
      await q("select 1 from turno where id = $1 and estado = 'cancelado'", [turnoId]),
    ).toHaveLength(1);
  });

  it("un botón interactivo (button_reply) funciona igual; un payload que no es de un recordatorio sigue el camino de siempre (el bot)", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const turnoId = await turnoDirecto(t, c.clienteId, local(LUNES, "15:00"));
    await tocar(
      cuerpoBoton(t, TEL_A, `rec:c:${turnoId}`, "Confirmo", { interactive: true }).cuerpo,
    );
    await esperar(async () => textosEnviados().length === 1);
    expect(await q("select 1 from confirmacion_turno where turno_id = $1", [turnoId])).toHaveLength(
      1,
    );
    await tocar(cuerpoBoton(t, TEL_A, "otro:payload", "Algo").cuerpo);
    await esperar(async () => textosEnviados().length === 2);
    expect(textosEnviados()[1]?.texto).toContain("solo puedo leer mensajes de texto");
  });

  it("sin respuesta no pasa nada: el turno sigue reservado", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const turnoId = await turnoDirecto(t, c.clienteId, local(LUNES, "15:00"), {
      creadoAt: min(local("2030-01-06", "10:00"), -3 * 24 * 60),
    });
    reloj = local("2030-01-06", "10:00");
    await barrerRecordatorios(deps);
    reloj = local("2030-01-07", "09:00");
    await barrerRecordatorios(deps);
    expect(await estadoTurno(turnoId)).toBe("reservado");
    expect(await q("select 1 from confirmacion_turno")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Alertas al dueño (S3, S6, S7)
// ---------------------------------------------------------------------------

describe("alertas en el momento: seña recibida y turno cancelado (S3, S6, S7)", () => {
  const aDueno = () => plantillasEnviadas().filter((e) => e.para === sinMas(TEL_DUENO));
  const textoDe = (e: { componentes: { type: string; parameters: unknown[] }[] }) =>
    parametrosDe(e)[0]?.text ?? "";

  it("seña recibida: solo si está encendida y el celular verificado; sale del número del negocio al del dueño, una sola vez, también con barridos en paralelo", async () => {
    const t = await crearTenant();
    await alertas(t);
    const c = await cliente(t);
    const { turnoId } = await turnoPagado(t, c.clienteId, local(LUNES, "15:00"));
    const r = await Promise.all([1, 2, 3, 4].map(() => barrerAlertasInmediatas(deps)));
    expect(r.reduce((n, x) => n + x.senas, 0)).toBe(1);
    expect(aDueno()).toHaveLength(1);
    const [e] = aDueno();
    expect(e).toMatchObject({
      nombre: "alerta_sena",
      phoneNumberId: t.phoneNumberId,
      para: sinMas(TEL_DUENO),
    });
    expect(textoDe(e as never)).toBe("💰 Seña recibida: $3.000 de Cecilia por Corte, lunes 15:00.");
    const [pago] = await q("select id from pago where turno_id = $1", [turnoId]);
    expect(await notificaciones(t, "sena_recibida")).toEqual([{ clave: pago?.id }]);
    await barrerAlertasInmediatas(deps);
    expect(aDueno()).toHaveLength(1);
    // No es una conversación de cliente: no hay mensajes del negocio en ninguna bandeja.
    expect(
      await q("select 1 from mensaje where negocio_id = $1 and direccion = 'saliente'", [
        t.negocioId,
      ]),
    ).toHaveLength(0);
    expect(textoLogs()).not.toContain("Seña recibida");
    expect(textoLogs()).not.toContain(sinMas(TEL_DUENO));
  });

  it("apagada, sin celular verificado o sin preferencias guardadas: no manda ni reclama nada", async () => {
    const apagada = await crearTenant();
    const sinVerificar = await crearTenant();
    const sinPrefs = await crearTenant();
    await alertas(apagada, { sena: false, cancelado: false });
    await alertas(sinVerificar, { verificado: false });
    for (const [t, tel] of [
      [apagada, TEL_A],
      [sinVerificar, TEL_A],
      [sinPrefs, TEL_A],
    ] as const) {
      const c = await cliente(t, tel);
      const { turnoId, ctx } = await turnoPagado(t, c.clienteId, local(LUNES, "15:00"));
      await cancelarTurno(appDb, ctx, { turnoId, ahora: reloj, quienCancela: "cliente" });
    }
    await barrerAlertasInmediatas(deps);
    expect(wa.outbox).toHaveLength(0);
    for (const t of [apagada, sinVerificar, sinPrefs]) {
      expect(await notificaciones(t, "sena_recibida")).toHaveLength(0);
      expect(await notificaciones(t, "turno_cancelado")).toHaveLength(0);
    }
  });

  it("turno cancelado por el cliente con seña reembolsable: dice quién canceló y que se devuelve la seña", async () => {
    const t = await crearTenant();
    await alertas(t, { sena: false });
    const c = await cliente(t);
    const { turnoId, ctx } = await turnoPagado(t, c.clienteId, local(LUNES, "15:00"));
    await cancelarTurno(appDb, ctx, { turnoId, ahora: reloj, quienCancela: "cliente" });
    await barrerAlertasInmediatas(deps);
    expect(aDueno().map((e) => [e.nombre, textoDe(e as never)])).toEqual([
      [
        "alerta_cancelado",
        "❌ Turno cancelado por el cliente: Cecilia, Corte, lunes 15:00. Se está devolviendo la seña de $3.000.",
      ],
    ]);
    await barrerAlertasInmediatas(deps);
    expect(aDueno()).toHaveLength(1);
    expect(await notificaciones(t, "turno_cancelado")).toEqual([{ clave: turnoId }]);
  });

  it("cancelado por el negocio, con la seña ya devuelta, retenida o sin seña: cada uno cuenta su resultado", async () => {
    const t = await crearTenant();
    await alertas(t, { sena: false });
    const c = await cliente(t);
    const devuelta = await turnoPagado(t, c.clienteId, local(LUNES, "11:00"));
    await cancelarTurno(appDb, devuelta.ctx, {
      turnoId: devuelta.turnoId,
      ahora: reloj,
      quienCancela: "negocio",
    });
    await q(
      "update pago set estado = 'reembolsado', reembolso_id = 'rf-1', reembolsado_at = now() where turno_id = $1",
      [devuelta.turnoId],
    );
    await barrerAlertasInmediatas(deps);
    const retenida = await turnoPagado(t, c.clienteId, local(LUNES, "13:00"));
    reloj = local("2030-01-07", "10:00"); // faltan 3 h: fuera del plazo de reembolso del cliente
    await cancelarTurno(appDb, retenida.ctx, {
      turnoId: retenida.turnoId,
      ahora: reloj,
      quienCancela: "cliente",
    });
    const sin = await turnoDirecto(t, c.clienteId, local(LUNES, "17:00"));
    await cancelarTurno(appDb, retenida.ctx, {
      turnoId: sin,
      ahora: reloj,
      quienCancela: "negocio",
    });
    await barrerAlertasInmediatas(deps);
    const textos = aDueno()
      .map((e) => textoDe(e as never))
      .sort();
    expect(textos).toEqual(
      [
        "❌ Turno cancelado por el negocio: Cecilia, Corte, lunes 11:00. Ya se devolvió la seña de $3.000.",
        "❌ Turno cancelado por el cliente: Cecilia, Corte, lunes 13:00. La seña de $3.000 se queda en el negocio (cancelación fuera del plazo de reembolso).",
        "❌ Turno cancelado por el negocio: Cecilia, Corte, lunes 17:00. No había seña.",
      ].sort(),
    );
  });

  it("la cancelación que hizo el botón «Cancelar» del recordatorio también avisa al dueño", async () => {
    const t = await crearTenant();
    await alertas(t, { sena: false });
    const c = await cliente(t);
    const { turnoId } = await turnoPagado(t, c.clienteId, local(LUNES, "15:00"));
    // El cliente acaba de tocar el botón: la ventana de 24 h está abierta.
    await q("update conversacion set ultimo_mensaje_cliente_at = $2 where id = $1", [
      c.conversacionId,
      AHORA,
    ]);
    await sistema.encolarRespuestaRecordatorio({
      negocioId: t.negocioId,
      conversacionId: c.conversacionId,
      mensajeId: (
        await q("select id from mensaje where conversacion_id = $1", [c.conversacionId])
      )[0]?.id as string,
      accion: "cancelar",
      turnoId,
    });
    await esperar(async () => textosEnviados().length > 0);
    await barrerAlertasInmediatas(deps);
    expect(aDueno().map((e) => textoDe(e as never))).toEqual([
      "❌ Turno cancelado por el cliente: Cecilia, Corte, lunes 15:00. Se está devolviendo la seña de $3.000.",
    ]);
  });

  it("una reprogramación no es una cancelación; un turno que nunca se pagó (pendiente de seña) tampoco; uno viejo no se avisa tarde", async () => {
    const t = await crearTenant();
    await alertas(t, { sena: false });
    const c = await cliente(t);
    const { turnoId, ctx } = await turnoPagado(t, c.clienteId, local(LUNES, "15:00"));
    await reprogramarTurno(appDb, ctx, {
      turnoId,
      ahora: reloj,
      nuevoInicio: local(LUNES, "16:00"),
    });
    const pendiente = await reservarConSena(appDb, ctx, {
      servicioId: t.corte,
      profesionalId: t.profesional,
      inicio: local(LUNES, "18:00"),
      cliente: { nombre: "Cecilia", telefono: TEL_A },
      clienteId: c.clienteId,
      ahora: reloj,
    });
    await cancelarTurno(appDb, ctx, {
      turnoId: pendiente.turno.id,
      ahora: reloj,
      quienCancela: "negocio",
    });
    reloj = min(reloj, 90); // hora y media después: la ventana de eventos es de una hora
    await barrerAlertasInmediatas(deps);
    expect(wa.outbox).toHaveLength(0);
  });

  it("dentro de la ventana de 24 h del dueño (le escribió al número del negocio) va texto libre; fuera, la plantilla", async () => {
    const t = await crearTenant();
    await alertas(t, { sena: false });
    const c = await cliente(t);
    const a = await turnoPagado(t, c.clienteId, local(LUNES, "11:00"));
    await cancelarTurno(appDb, a.ctx, {
      turnoId: a.turnoId,
      ahora: reloj,
      quienCancela: "negocio",
    });
    await barrerAlertasInmediatas(deps);
    expect(aDueno()).toHaveLength(1);
    await registrarMensajeEntrante(workerDb, {
      negocioId: t.negocioId,
      telefono: TEL_DUENO,
      waMessageId: `wamid.${randomUUID()}`,
      tipo: "texto",
      contenido: "hola",
      ahora: min(reloj, -5),
    });
    const b = await turnoPagado(t, c.clienteId, local(LUNES, "13:00"));
    await cancelarTurno(appDb, b.ctx, {
      turnoId: b.turnoId,
      ahora: reloj,
      quienCancela: "negocio",
    });
    await barrerAlertasInmediatas(deps);
    expect(textosEnviados().map((e) => e.para)).toEqual([sinMas(TEL_DUENO)]);
    expect(textosEnviados()[0]?.texto).toContain("Turno cancelado por el negocio");
  });

  it("sin plantilla configurada y con la ventana cerrada no manda ni reclama; el tope por hora frena y lo no enviado queda para después", async () => {
    const t = await crearTenant();
    await alertas(t, { sena: false });
    const c = await cliente(t);
    const mk = async (hora: string) => {
      const x = await turnoPagado(t, c.clienteId, local(LUNES, hora));
      await cancelarTurno(appDb, x.ctx, {
        turnoId: x.turnoId,
        ahora: reloj,
        quienCancela: "negocio",
      });
    };
    await mk("10:00");
    const { alertaCancelado: _a, ...sin } = deps.plantillas;
    deps.plantillas = sin;
    await barrerAlertasInmediatas(deps);
    expect(wa.outbox).toHaveLength(0);
    expect(await notificaciones(t, "turno_cancelado")).toHaveLength(0);
    deps.plantillas = { ...sin, alertaCancelado: "alerta_cancelado" };
    await mk("11:00");
    await mk("12:00");
    deps.panel = { ...(deps.panel as NonNullable<typeof deps.panel>), maxDuenoHora: 2 };
    await barrerAlertasInmediatas(deps);
    expect(aDueno()).toHaveLength(2);
    expect(await notificaciones(t, "turno_cancelado")).toHaveLength(2);
    reloj = min(reloj, 61); // la hora siguiente: sigue dentro de lo que se avisa? (la ventana de eventos es de 60 min)
    deps.panel = {
      ...(deps.panel as NonNullable<typeof deps.panel>),
      maxDuenoHora: 50,
      ventanaEventosMs: 3 * H,
    };
    await barrerAlertasInmediatas(deps);
    expect(aDueno()).toHaveLength(3);
  });

  it("un fallo de WhatsApp al avisar no se reintenta ni duplica, y no tira abajo al resto", async () => {
    const t = await crearTenant();
    await alertas(t, { sena: false });
    const c = await cliente(t);
    const a = await turnoPagado(t, c.clienteId, local(LUNES, "11:00"));
    await cancelarTurno(appDb, a.ctx, {
      turnoId: a.turnoId,
      ahora: reloj,
      quienCancela: "negocio",
    });
    wa.fallarCon("rate_limit");
    const r = await barrerAlertasInmediatas(deps);
    expect(r).toMatchObject({ canceladas: 0, errores: 0 });
    wa.fallarCon(null);
    await barrerAlertasInmediatas(deps);
    expect(wa.outbox).toHaveLength(0);
    expect(textoLogs()).toContain('"codigo":"rate_limit"');
  });

  it("aísla negocios: cada dueño recibe solo lo de su negocio y desde el número del suyo", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    await alertas(a, { celular: "+5491100000001", cancelado: false });
    await alertas(b, { celular: "+5491100000002", cancelado: false });
    const ca = await cliente(a, TEL_A);
    const cb = await cliente(b, TEL_B);
    await turnoPagado(a, ca.clienteId, local(LUNES, "15:00"));
    await turnoPagado(b, cb.clienteId, local(LUNES, "15:00"), TEL_B);
    await barrerAlertasInmediatas(deps);
    const salidas = plantillasEnviadas("alerta_sena").map((e) => [e.phoneNumberId, e.para]);
    expect(salidas).toHaveLength(2);
    expect(salidas).toContainEqual([a.phoneNumberId, "5491100000001"]);
    expect(salidas).toContainEqual([b.phoneNumberId, "5491100000002"]);
  });
});

describe("algo anda mal (S7)", () => {
  const aDueno = () => plantillasEnviadas("alerta_algo_mal");

  it("un aviso por motivo y por día local; al día siguiente vuelve a avisar; cada motivo tiene su texto", async () => {
    const t = await crearTenant();
    await alertas(t);
    expect(
      await alertarAlgoAndaMal(deps, { negocioId: t.negocioId, motivo: "whatsapp_desconectado" }),
    ).toBe("enviado");
    expect(
      await alertarAlgoAndaMal(deps, { negocioId: t.negocioId, motivo: "whatsapp_desconectado" }),
    ).toBe("ya_enviado");
    expect(
      await alertarAlgoAndaMal(deps, { negocioId: t.negocioId, motivo: "mp_desconectado" }),
    ).toBe("enviado");
    expect(await alertarAlgoAndaMal(deps, { negocioId: t.negocioId, motivo: "mp_token" })).toBe(
      "enviado",
    );
    expect(aDueno()).toHaveLength(3);
    const textos = aDueno().map((e) => parametrosDe(e as never)[0]?.text);
    expect(textos[0]).toContain("WhatsApp parece desconectado");
    expect(textos[1]).toContain("Mercado Pago no está conectado");
    expect(textos[2]).toContain("renovar el acceso a Mercado Pago");
    reloj = min(AHORA, 24 * 60);
    expect(
      await alertarAlgoAndaMal(deps, { negocioId: t.negocioId, motivo: "whatsapp_desconectado" }),
    ).toBe("enviado");
  });

  it("un reembolso agotado se avisa una sola vez por pago (aunque pasen los días)", async () => {
    const t = await crearTenant();
    await alertas(t);
    const p = {
      negocioId: t.negocioId,
      motivo: "reembolso_agotado" as const,
      referencia: randomUUID(),
    };
    const r = await Promise.all([1, 2, 3].map(() => alertarAlgoAndaMal(deps, p)));
    expect(r.filter((x) => x === "enviado")).toHaveLength(1);
    reloj = min(AHORA, 3 * 24 * 60);
    expect(await alertarAlgoAndaMal(deps, p)).toBe("ya_enviado");
    expect(await alertarAlgoAndaMal(deps, { ...p, referencia: randomUUID() })).toBe("enviado");
    expect(aDueno()).toHaveLength(2);
  });

  it("apagada o sin celular verificado: no avisa", async () => {
    const apagada = await crearTenant();
    const sinVerificar = await crearTenant();
    await alertas(apagada, { algoMal: false });
    await alertas(sinVerificar, { verificado: false });
    for (const t of [apagada, sinVerificar, await crearTenant()]) {
      expect(await alertarAlgoAndaMal(deps, { negocioId: t.negocioId, motivo: "mp_token" })).toBe(
        "no_aplica",
      );
    }
    expect(wa.outbox).toHaveLength(0);
  });

  it("por la cola: el job de incidentes colapsa repeticiones y avisa una vez", async () => {
    const t = await crearTenant();
    await alertas(t);
    for (let i = 0; i < 4; i++) {
      await sistema.encolarAlgoAndaMal({ negocioId: t.negocioId, motivo: "mp_desconectado" });
    }
    await esperar(async () => aDueno().length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(aDueno()).toHaveLength(1);
  });

  it("los puntos que detectan problemas avisan sin romper nada: token de WhatsApp ilegible → incidente; el aviso que falla no afecta al cobro", async () => {
    const t = await crearTenant();
    await q("update wa_cuenta set access_token_cifrado = 'basura' where negocio_id = $1", [
      t.negocioId,
    ]);
    const c = await cliente(t);
    const turnoId = await turnoDirecto(t, c.clienteId, local(LUNES, "15:00"), {
      creadoAt: min(local("2030-01-06", "10:00"), -3 * 24 * 60),
    });
    reloj = local("2030-01-06", "10:00");
    expect(await barrerRecordatorios(deps)).toMatchObject({ enviados: 0, fallidos: 1 });
    expect(incidentes).toEqual([{ negocioId: t.negocioId, motivo: "whatsapp_desconectado" }]);
    expect(turnoId).toBeTruthy();
    // El aviso de un problema de Mercado Pago que no se pudo encolar jamás propaga el error.
    expect(() =>
      avisarProblemaMp(
        {
          avisos: {
            linkCreado: async () => {},
            pagoConfirmado: async () => {},
            algoAndaMal: async () => {
              throw new Error("redis caído");
            },
          },
          log,
        },
        { negocioId: t.negocioId, motivo: "mp_token" },
      ),
    ).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(textoLogs()).toContain("pago.aviso_problema_no_encolado");
  });
});

// ---------------------------------------------------------------------------
// 5. Resúmenes diario y semanal (S3, S7)
// ---------------------------------------------------------------------------

describe("resumen diario (S3, S7)", () => {
  const aDueno = () => plantillasEnviadas("alerta_resumen_diario");
  const dia = (hora: string) => local(LUNES, hora);

  async function escenario(zona = BA) {
    const t = await crearTenant(zona);
    await alertas(t, { diarioHora: 8 });
    const c = await cliente(t);
    return { t, c };
  }

  it("a la hora local configurada manda los turnos del día (con quién confirmó y las señas pendientes); antes no; una sola vez por día", async () => {
    const { t, c } = await escenario();
    const confirmado = await turnoDirecto(t, c.clienteId, dia("10:00"));
    await turnoDirecto(t, c.clienteId, dia("11:30"));
    await q("insert into confirmacion_turno (turno_id, negocio_id) values ($1, $2)", [
      confirmado,
      t.negocioId,
    ]);
    // un turno pendiente de seña, uno cancelado y uno de mañana no entran en la lista
    const usuarioId = await asegurarUsuarioBot(workerDb, t.negocioId);
    await reservarConSena(
      appDb,
      { usuarioId, negocioId: t.negocioId },
      {
        servicioId: t.corte,
        profesionalId: t.profesional,
        inicio: dia("16:00"),
        cliente: { nombre: "Beto", telefono: TEL_B },
        ahora: reloj,
      },
    );
    await turnoDirecto(t, c.clienteId, dia("12:00"), { estado: "cancelado" });
    await turnoDirecto(t, c.clienteId, local("2030-01-08", "10:00"));
    reloj = local(LUNES, "07:59");
    expect(await barrerResumenes(deps)).toMatchObject({ diarios: 0 });
    reloj = dia("08:00");
    const r = await Promise.all([1, 2, 3].map(() => barrerResumenes(deps)));
    expect(r.reduce((n, x) => n + x.diarios, 0)).toBe(1);
    expect(aDueno()).toHaveLength(1);
    const [e] = aDueno();
    expect(e).toMatchObject({ phoneNumberId: t.phoneNumberId, para: sinMas(TEL_DUENO) });
    expect(parametrosDe(e as never)[0]?.text).toBe(
      "📅 Turnos de hoy en Barbería Don Pedro (2): · 10:00 Cecilia · Corte (Ana) ✅ confirmó · 11:30 Cecilia · Corte (Ana) · Esperando la seña: 1.",
    );
    expect(await notificaciones(t, "resumen_diario")).toEqual([{ clave: LUNES }]);
    reloj = dia("08:05");
    await barrerResumenes(deps);
    expect(aDueno()).toHaveLength(1);
  });

  it("con el worker caído sale hasta 3 h después de la hora configurada; pasado eso ya no (nunca un «a primera hora» a la tarde)", async () => {
    const { t, c } = await escenario();
    await turnoDirecto(t, c.clienteId, dia("15:00"));
    reloj = dia("10:59");
    expect((await barrerResumenes(deps)).diarios).toBe(1);
    const otro = await escenario();
    await turnoDirecto(otro.t, otro.c.clienteId, dia("15:00"));
    reloj = dia("11:00");
    expect((await barrerResumenes(deps)).diarios).toBe(0);
    expect(await notificaciones(otro.t, "resumen_diario")).toHaveLength(0);
  });

  it("un día sin turnos no manda nada; el día siguiente, con turnos, sí", async () => {
    const { t, c } = await escenario();
    reloj = dia("08:00");
    expect((await barrerResumenes(deps)).diarios).toBe(0);
    await turnoDirecto(t, c.clienteId, local("2030-01-08", "10:00"));
    reloj = local("2030-01-08", "08:00");
    expect((await barrerResumenes(deps)).diarios).toBe(1);
    expect(await notificaciones(t, "resumen_diario")).toEqual([{ clave: "2030-01-08" }]);
  });

  it("respeta la hora configurada (resumenDiarioHora), el interruptor y la verificación del celular", async () => {
    const t = await crearTenant();
    await alertas(t, { diarioHora: 20 });
    const apagado = await crearTenant();
    await alertas(apagado, { diario: false });
    const sinVerificar = await crearTenant();
    await alertas(sinVerificar, { verificado: false });
    for (const x of [t, apagado, sinVerificar]) {
      const c = await cliente(x, TEL_A);
      await turnoDirecto(x, c.clienteId, dia("17:00"));
    }
    reloj = dia("08:00");
    expect((await barrerResumenes(deps)).diarios).toBe(0);
    reloj = dia("20:00");
    expect((await barrerResumenes(deps)).diarios).toBe(1);
    expect(aDueno().map((e) => e.phoneNumberId)).toEqual([t.phoneNumberId]);
  });

  it("zona con horario de verano: las 08:00 de Nueva York son 12:00Z en verano (EDT) y 13:00Z en invierno (EST)", async () => {
    const { t, c } = await escenario(NY);
    await turnoDirecto(t, c.clienteId, new Date("2030-03-11T16:00:00Z"), {
      creadoAt: new Date("2030-03-01T12:00:00Z"),
    });
    reloj = new Date("2030-03-11T11:59:00Z");
    expect((await barrerResumenes(deps)).diarios).toBe(0);
    reloj = new Date("2030-03-11T12:00:00Z");
    expect((await barrerResumenes(deps)).diarios).toBe(1);
    expect(await notificaciones(t, "resumen_diario")).toEqual([{ clave: "2030-03-11" }]);
  });
});

describe("resumen semanal (S3, S5, S7)", () => {
  const LUNES_14 = local("2030-01-14", "09:00");
  const aDueno = () => plantillasEnviadas("alerta_resumen_semanal");

  async function escenario() {
    const t = await crearTenant();
    await alertas(t, { diario: false, semanal: true, semanalDia: 1, semanalHora: 9 });
    const c = await cliente(t);
    // la semana pasada (07/01–13/01): dos atendidos y un ausente
    await turnoDirecto(t, c.clienteId, local("2030-01-08", "10:00"), { estado: "completado" });
    await turnoDirecto(t, c.clienteId, local("2030-01-09", "10:00"), { estado: "completado" });
    await turnoDirecto(t, c.clienteId, local("2030-01-10", "10:00"), { estado: "ausente" });
    return { t, c };
  }

  it("sin clave de IA usa la plantilla armada por código con los números del negocio; el día y la hora configurados; una vez por semana", async () => {
    const { t } = await escenario();
    reloj = min(LUNES_14, -1);
    expect((await barrerResumenes(deps)).semanales).toBe(0);
    reloj = LUNES_14;
    const r = await Promise.all([1, 2].map(() => barrerResumenes(deps)));
    expect(r.reduce((n, x) => n + x.semanales, 0)).toBe(1);
    const texto = parametrosDe(aDueno()[0] as never)[0]?.text ?? "";
    expect(texto).not.toContain("modo de prueba");
    expect(aDueno()).toHaveLength(1);
    expect(texto).toContain("$14.000");
    expect(texto.length).toBeLessThanOrEqual(600);
    expect(await notificaciones(t, "resumen_semanal")).toEqual([{ clave: "2030-01-14" }]);
    reloj = min(LUNES_14, 10);
    await barrerResumenes(deps);
    expect(aDueno()).toHaveLength(1);
    // el martes no toca
    reloj = local("2030-01-15", "09:00");
    expect((await barrerResumenes(deps)).semanales).toBe(0);
  });

  it("con IA: usa el texto del modelo si solo usa cifras del negocio; si inventa una cifra, cae a la plantilla", async () => {
    const { t, c } = await escenario();
    let respuesta =
      "Esta semana ingresaron $14.000 y faltó 1 persona. ¿Querés subir la seña para que no te dejen plantado?";
    const real: ProveedorLLM = {
      nombre: "stub",
      modo: "real",
      generar: async () => ({ texto: respuesta, llamadas: [] }),
      transmitir: async function* () {},
    };
    deps.llm = real;
    reloj = LUNES_14;
    expect((await barrerResumenes(deps)).semanales).toBe(1);
    expect(parametrosDe(aDueno()[0] as never)[0]?.text).toBe(respuesta);
    // otra semana: el modelo inventa una cifra → nunca llega al dueño
    respuesta = "Esta semana ingresaron $999.999. ¿Querés subir la seña?";
    reloj = local("2030-01-21", "09:00");
    await turnoDirecto(t, c.clienteId, local("2030-01-15", "10:00"), { estado: "completado" });
    expect((await barrerResumenes(deps)).semanales).toBe(1);
    const ultimo = parametrosDe(aDueno()[aDueno().length - 1] as never)[0]?.text ?? "";
    expect(ultimo).not.toContain("999.999");
    expect(ultimo).toContain("$7.000");
  });

  it("si el modelo se cae igual sale el resumen (plantilla) y no hay error", async () => {
    await escenario();
    deps.llm = {
      nombre: "stub",
      modo: "real",
      generar: async () => {
        throw new Error("proveedor caído");
      },
      transmitir: async function* () {},
    };
    reloj = LUNES_14;
    expect(await barrerResumenes(deps)).toMatchObject({ semanales: 1, errores: 0 });
    expect(parametrosDe(aDueno()[0] as never)[0]?.text).toContain("$14.000");
  });

  it("apagado (por defecto) o sin celular verificado: no manda", async () => {
    const t = await crearTenant();
    await alertas(t, { diario: false });
    const sinVerificar = await crearTenant();
    await alertas(sinVerificar, { diario: false, semanal: true, verificado: false });
    expect(t.negocioId).toBeTruthy();
    reloj = LUNES_14;
    expect(await barrerResumenes(deps)).toMatchObject({ semanales: 0 });
    expect(wa.outbox).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 6. Autocompletado (S9) y programación de los jobs
// ---------------------------------------------------------------------------

describe("autocompletado a las 48 h (S9)", () => {
  it("pasa a completado los reservados con fin + 48 h cumplido, en lotes, y deja lo demás; repetirlo o hacerlo en paralelo no pisa nada", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const viejos: string[] = [];
    for (let i = 0; i < 5; i++) {
      viejos.push(
        await turnoDirecto(t, c.clienteId, new Date(AHORA.getTime() - 100 * H - i * 2 * H)),
      );
    }
    // fin exactamente 48 h antes de AHORA (inicio 30 min antes): ya cuenta; 1 min menos: todavía no
    const justo = await turnoDirecto(
      t,
      c.clienteId,
      new Date(AHORA.getTime() - 48 * H - 30 * 60_000),
    );
    const otroProfesional = randomUUID();
    await q(
      "insert into profesional (id, negocio_id, nombre, clave) values ($1, $2, 'Beto', 'beto')",
      [otroProfesional, t.negocioId],
    );
    await q(
      "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
      [t.negocioId, otroProfesional, t.corte],
    );
    const casi = await turnoDirecto(
      t,
      c.clienteId,
      new Date(AHORA.getTime() - 48 * H - 30 * 60_000 + 60_000),
      { profesional: otroProfesional },
    );
    const marcado = await turnoDirecto(t, c.clienteId, new Date(AHORA.getTime() - 200 * H), {
      estado: "ausente",
    });
    const cancelado = await turnoDirecto(t, c.clienteId, new Date(AHORA.getTime() - 200 * H), {
      estado: "cancelado",
    });
    const r = await Promise.all([1, 2, 3].map(() => ejecutarAutocompletar(deps)));
    expect(r.reduce((n, x) => n + x.completados, 0)).toBe(6);
    const estados = async (ids: string[]) =>
      (await q("select estado from turno where id = any($1) order by id", [ids])).map(
        (f) => f.estado,
      );
    expect(await estados([...viejos, justo])).toEqual(Array(6).fill("completado"));
    expect(await estados([casi])).toEqual(["reservado"]);
    expect(await estados([marcado])).toEqual(["ausente"]);
    expect(await estados([cancelado])).toEqual(["cancelado"]);
    expect(await ejecutarAutocompletar(deps)).toMatchObject({ completados: 0 });
  });

  it("por la cola (job `autocompletar-turnos`) y registra los jobs repetibles del panel", async () => {
    const t = await crearTenant();
    const c = await cliente(t);
    const id = await turnoDirecto(t, c.clienteId, new Date(AHORA.getTime() - 100 * H));
    await sistema.queue.add("autocompletar-turnos", {}, { attempts: 1 });
    await esperar(
      async () =>
        (await q("select estado from turno where id = $1", [id]))[0]?.estado === "completado",
    );
    await sistema.programar();
    const programados = (await sistema.queue.getJobSchedulers()).map((s) => s.name);
    for (const nombre of [
      "barrido-recordatorios",
      "barrido-alertas",
      "barrido-resumenes",
      "autocompletar-turnos",
      "reanudar-pendientes",
    ]) {
      expect(programados).toContain(nombre);
    }
  });
});
