import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  crearProveedorFalso,
  crearSTTFalso,
  type ProveedorLLMFalso,
  type ProveedorSTTFalso,
  TEXTO_DERIVACION,
} from "@turnia/ai";
import { cifrarToken, referenciaExterna } from "@turnia/core";
import {
  asegurarUsuarioBot,
  borrarCliente,
  confirmarPago,
  derivarConversacion,
  getDatabaseUrl,
  leerConversacionParaBot,
  marcarMensajesAtendidos,
  negocioPorPhoneNumberId,
  obtenerConversacion,
  registrarEstadoEntrega,
  registrarLinkDePago,
  registrarMensajeEntrante,
  registrarMensajeSaliente,
  reservarConSena,
  responderComoPersona,
  schema,
  tomarConversacion,
} from "@turnia/db";
import { tolerateForcedTermination } from "@turnia/db/testing";
import { crearProveedorPagosFalso, type ProveedorPagosFalso } from "@turnia/pagos";
import {
  crearProveedorWhatsAppFalso,
  cuerpoWebhookDe,
  type EventoWhatsApp,
  type ProveedorWhatsAppFalso,
} from "@turnia/whatsapp";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getRedisUrl } from "../config.js";
import { crearConexionRedis } from "../ejemplo.js";
import { createHealthServer } from "../health.js";
import { crearLinkSena } from "../pagos/crear-link.js";
import { procesarPago } from "../pagos/procesar-pago.js";
import { atenderConversacion, TEXTO_AUDIO_ILEGIBLE } from "./atender.js";
import {
  enviarConfirmacion,
  enviarLinkSena,
  enviarMensajePersona,
  PayloadEnviarMensajePersona,
} from "./avisos.js";
import { crearSistemaWhatsapp, type SistemaWhatsapp } from "./cola.js";
import type { DepsWhatsapp } from "./deps.js";
import { crearEjecutor } from "./ejecutor.js";
import { enviarMensajeBot } from "./enviar.js";
import { crearManejadoresWhatsapp, WA_WEBHOOK_PATH } from "./webhook.js";

// Fase 5 · T5 (S1, S4, S6, S7): el bot de WhatsApp de punta a punta con Postgres y Redis reales y proveedores simulados
// (WhatsApp, modelo, transcripción, Mercado Pago).

const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/drizzle",
);
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const sufijo = randomUUID().replace(/-/g, "").slice(0, 16);
const appRole = `turnia_wa_app_${sufijo}`;
const workerRole = `turnia_wa_worker_${sufijo}`;
const rolePassword = randomBytes(24).toString("hex");
const CLAVE_WA = new Uint8Array(randomBytes(32));
const CLAVE_PAGOS = new Uint8Array(randomBytes(32));
const APP_SECRET = "app-secret-de-prueba";
const LINK_MP = "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=prueba-1";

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

const local = (fecha: string, hora: string) => new Date(`${fecha}T${hora}:00-03:00`);
const AHORA = local("2030-01-06", "12:00");
const LUNES = "2030-01-07";
const min = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const TEL_A = "+5491155550001";
const TEL_B = "+5491155550002";
const sinMas = (t: string) => t.replace(/^\+/, "");

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
  profesional: string;
  corte: string;
  phoneNumberId: string;
  mpUserId: string;
}

async function crearTenant(): Promise<Tenant> {
  const owner = randomUUID();
  const staff = randomUUID();
  const negocioId = randomUUID();
  const profesional = randomUUID();
  const corte = randomUUID();
  const phoneNumberId = String(Math.floor(Math.random() * 1e12) + 1e12);
  const mpUserId = String(Math.floor(Math.random() * 1e9) + 1e9);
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
    `insert into config_turnos (negocio_id, sena_tipo, sena_valor, sena_reembolsable_hasta_horas, info)
     values ($1, 'fija', 3000, 24, $2)`,
    [
      negocioId,
      JSON.stringify({
        direccion: "Av. Siempreviva 742",
        mediosDePago: ["efectivo"],
        datosUtiles: [],
      }),
    ],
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
  for (const dia of [1, 2, 3, 4, 5]) {
    await q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '10:00', '20:00')",
      [negocioId, dia],
    );
  }
  await q(
    `insert into wa_cuenta (negocio_id, phone_number_id, waba_id, display_phone, access_token_cifrado)
     values ($1, $2, '999', '+54 9 11 5555-0000', $3)`,
    [negocioId, phoneNumberId, cifrarToken("token-de-wa-del-negocio", CLAVE_WA)],
  );
  await q(
    `insert into mp_cuenta (negocio_id, mp_user_id, access_token_cifrado, refresh_token_cifrado, expira_at, scope)
     values ($1, $2, $3, $4, $5, 'offline_access read write')`,
    [
      negocioId,
      mpUserId,
      cifrarToken("falso-access-semilla", CLAVE_PAGOS),
      cifrarToken("falso-refresh-semilla", CLAVE_PAGOS),
      min(AHORA, 60 * 24 * 30),
    ],
  );
  return { negocioId, owner, staff, profesional, corte, phoneNumberId, mpUserId };
}

// ---------------------------------------------------------------------------
// Sistema bajo prueba
// ---------------------------------------------------------------------------

let reloj = AHORA;
let logs: { evento: string; datos: Record<string, unknown> }[] = [];
let wa: ProveedorWhatsAppFalso;
let llm: ProveedorLLMFalso;
let stt: ProveedorSTTFalso;
let sistema: SistemaWhatsapp;
let deps: DepsWhatsapp;
let linkAutomatico: boolean;
let linksPedidos: string[];
let plantillas: DepsWhatsapp["plantillas"];
let guion: Parameters<typeof crearProveedorFalso>[0];
let base: string;
let cerrarServidor: () => Promise<void>;
let concurrentes: number;
let maxConcurrentes: number;
let esperaLlm: number;

const log = (evento: string, datos: Record<string, unknown> = {}) => {
  logs.push({ evento, datos });
};
const textoLogs = () => JSON.stringify(logs);

function crearLlm(): ProveedorLLMFalso {
  const base = crearProveedorFalso((s, n) => {
    const g = guion;
    if (typeof g === "function") return g(s, n);
    const x = g?.[n];
    if (x === undefined) throw new Error(`guion agotado (turno ${n + 1})`);
    return x;
  });
  return {
    ...base,
    async generar(s) {
      concurrentes++;
      maxConcurrentes = Math.max(maxConcurrentes, concurrentes);
      try {
        if (esperaLlm > 0) await new Promise((r) => setTimeout(r, esperaLlm));
        return await base.generar(s);
      } finally {
        concurrentes--;
      }
    },
  } as ProveedorLLMFalso;
}

beforeEach(async () => {
  await q("delete from mensaje");
  await q("delete from pago");
  await q("delete from turno");
  reloj = AHORA;
  logs = [];
  wa = crearProveedorWhatsAppFalso();
  stt = crearSTTFalso("quiero un turno para el lunes");
  guion = [];
  llm = crearLlm();
  linkAutomatico = false;
  linksPedidos = [];
  concurrentes = 0;
  maxConcurrentes = 0;
  esperaLlm = 0;
  plantillas = { idioma: "es_AR" };
  deps = {
    db: workerDb,
    dbApp: appDb,
    redis: conexion,
    wa,
    llm,
    stt,
    clave: CLAVE_WA,
    ahora: () => reloj,
    log,
    plantillas,
    audioMaxBytes: 64 * 1024,
    limites: { porConversacionHora: 100, porNegocioHora: 1000 },
    esperaLinkMs: 400,
    plazoIaMs: 5000,
    encolarLinkSena: async (p) => {
      linksPedidos.push(p.pagoId);
      if (linkAutomatico) {
        setTimeout(() => {
          void registrarLinkDePago(workerDb, {
            pagoId: p.pagoId,
            preferenciaId: `pref-${p.pagoId}`,
            link: LINK_MP,
            ahora: reloj,
          });
        }, 40);
      }
    },
    encolarAvisoLink: (p, retardo) => sistema.encolarAvisoLink(p, retardo),
  };
  sistema = crearSistemaWhatsapp({
    conexion,
    nombreCola: `wa-test-${randomUUID()}`,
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
// Helpers de escenario
// ---------------------------------------------------------------------------

function mensajeWa(
  t: Tenant,
  o: Partial<EventoWhatsApp> & { de?: string; id?: string; texto?: string } = {},
) {
  return {
    tipo: "mensaje",
    de: o.de ?? sinMas(TEL_A),
    waMessageId: o.id ?? `wamid.${randomUUID()}`,
    timestamp: reloj,
    tipoMensaje: "texto",
    texto: o.texto ?? "hola! tenés turno para el lunes?",
    nombrePerfil: "Cecilia",
    phoneNumberId: t.phoneNumberId,
    ...o,
  } as EventoWhatsApp;
}

async function entregar(_t: Tenant, ...eventos: EventoWhatsApp[]) {
  const cuerpos = eventos.map((e) => cuerpoWebhookDe(e) as { entry: unknown[] });
  const cuerpo = JSON.stringify({
    object: "whatsapp_business_account",
    entry: cuerpos.flatMap((c) => c.entry),
  });
  const firma = `sha256=${createHmac("sha256", APP_SECRET).update(cuerpo).digest("hex")}`;
  return fetch(`${base}${WA_WEBHOOK_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": firma },
    body: cuerpo,
  });
}

/** Un entrante registrado directo (sin pasar por el webhook) y su payload de job. */
async function entrante(
  t: Tenant,
  o: { telefono?: string; contenido?: string | null; tipo?: "texto" | "audio"; ahora?: Date } = {},
) {
  const r = await registrarMensajeEntrante(workerDb, {
    negocioId: t.negocioId,
    telefono: o.telefono ?? TEL_A,
    nombre: "Cecilia",
    waMessageId: `wamid.${randomUUID()}`,
    tipo: o.tipo ?? "texto",
    contenido: o.contenido === undefined ? "hola" : o.contenido,
    ahora: o.ahora ?? reloj,
  });
  return {
    ...r,
    payload: { negocioId: t.negocioId, conversacionId: r.conversacionId, mensajeId: r.mensajeId },
  };
}

const atender = (p: Parameters<typeof atenderConversacion>[1], ultimoIntento = false) =>
  atenderConversacion(deps, p, { ultimoIntento });

const salientes = (conversacionId: string) =>
  q(
    `select autor, tipo, contenido, estado_envio, clave_envio, wa_message_id from mensaje
     where conversacion_id = $1 and direccion = 'saliente' order by orden`,
    [conversacionId],
  );
const textosEnviados = () => wa.outbox.flatMap((e) => (e.tipo === "texto" ? [e.texto] : []));

async function esperar<T>(f: () => Promise<T | false | undefined>, ms = 10_000): Promise<T> {
  const limite = Date.now() + ms;
  while (Date.now() < limite) {
    const r = await f();
    if (r) return r;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`no ocurrió a tiempo: ${textoLogs()}`);
}

/** El turno pasa a `reservado` como en producción: con una seña acreditada (`confirmarPago`). */
async function pagarTurno(t: Tenant, turnoId: string) {
  await confirmarPago(workerDb, {
    negocioId: t.negocioId,
    turnoId,
    mpPaymentId: `mp-${randomUUID()}`,
    monto: 3000,
    ahora: min(AHORA, 1),
  });
}

const reservaLlm = (extra: object = {}) => [
  {
    llamadas: [
      {
        nombre: "reservarTurno",
        args: { servicio: "corte", profesional: "cualquiera", inicio: `${LUNES}T10:00`, ...extra },
      },
    ],
  },
  "Dale, te dejé el turno reservado. Te mando el link para abonar la seña.",
];

// ---------------------------------------------------------------------------

describe("webhook → job → respuesta (S1, S4, S7)", () => {
  it("un mensaje firmado se registra una vez, se atiende y la respuesta sale por WhatsApp (guardada antes de enviar)", async () => {
    const t = await crearTenant();
    guion = ["¡Hola! El lunes tengo 10:00 y 10:30. ¿Qué te querés hacer?"];
    const ev = mensajeWa(t);
    const res = await entregar(t, ev);
    expect(res.status).toBe(200);
    const [m] = await q("select conversacion_id, contenido from mensaje where wa_message_id = $1", [
      (ev as { waMessageId: string }).waMessageId,
    ]);
    expect(m?.contenido).toBe("hola! tenés turno para el lunes?");
    const conv = m?.conversacion_id as string;
    await esperar(async () => (await salientes(conv)).length > 0);
    await esperar(async () => (await salientes(conv))[0]?.estado_envio === "enviado");
    expect(textosEnviados()).toEqual([
      "¡Hola! El lunes tengo 10:00 y 10:30. ¿Qué te querés hacer?",
    ]);
    expect(wa.outbox.find((e) => e.tipo === "texto")).toMatchObject({
      tipo: "texto",
      para: sinMas(TEL_A),
      phoneNumberId: t.phoneNumberId,
    });
    const [s] = await salientes(conv);
    expect(s).toMatchObject({
      autor: "bot",
      tipo: "texto",
      wa_message_id: expect.stringMatching(/^wamid\./),
    });
    // Los entrantes quedan atendidos y no se loguea ningún texto del cliente.
    expect(
      await q(
        "select 1 from mensaje where conversacion_id = $1 and direccion = 'entrante' and atendido_at is null",
        [conv],
      ),
    ).toHaveLength(0);
    expect(textoLogs()).not.toContain("tenés turno");
    expect(textoLogs()).not.toContain("5491155550001");
  });

  it("la misma entrega dos veces (Meta reintenta): un mensaje, una respuesta", async () => {
    const t = await crearTenant();
    guion = ["¡Hola!"];
    const ev = mensajeWa(t);
    expect((await entregar(t, ev)).status).toBe(200);
    expect((await entregar(t, ev)).status).toBe(200);
    expect((await entregar(t, ev)).status).toBe(200);
    await esperar(async () => wa.outbox.length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(wa.outbox.filter((e) => e.tipo === "texto")).toHaveLength(1);
    expect(
      await q("select 1 from mensaje where direccion = 'entrante' and negocio_id = $1", [
        t.negocioId,
      ]),
    ).toHaveLength(1);
    expect(llm.solicitudes).toHaveLength(1);
  });

  it("los estados de entrega (entregado, leído) actualizan el mensaje y nunca retroceden", async () => {
    const t = await crearTenant();
    guion = ["¡Hola!"];
    await entregar(t, mensajeWa(t));
    const wamid = await esperar(async () => {
      const [f] = await q(
        "select wa_message_id from mensaje where direccion = 'saliente' and negocio_id = $1",
        [t.negocioId],
      );
      return (f?.wa_message_id as string | null) ?? false;
    });
    const estado = async () =>
      (await q("select estado_envio from mensaje where wa_message_id = $1", [wamid]))[0]
        ?.estado_envio;
    await entregar(t, {
      tipo: "estado",
      waMessageId: wamid,
      estado: "leido",
      phoneNumberId: t.phoneNumberId,
    });
    expect(await estado()).toBe("leido");
    await entregar(t, {
      tipo: "estado",
      waMessageId: wamid,
      estado: "entregado",
      phoneNumberId: t.phoneNumberId,
    });
    expect(await estado()).toBe("leido");
  });
});

describe("orden por conversación (S1, riesgo 4)", () => {
  it("una ráfaga de mensajes ya registrados se contesta UNA vez con todo el contexto", async () => {
    const t = await crearTenant();
    const a = await entrante(t, { contenido: "hola" });
    const b = await entrante(t, { contenido: "tenés turno?" });
    const c = await entrante(t, { contenido: "para el lunes" });
    guion = ["Hola, el lunes tengo lugar."];
    expect(await atender(a.payload)).toBe("respondido");
    expect(await atender(b.payload)).toBe("sin_pendientes");
    expect(await atender(c.payload)).toBe("sin_pendientes");
    expect(llm.solicitudes).toHaveLength(1);
    const ultimo = llm.solicitudes[0]?.mensajes
      .filter((m) => m.rol === "usuario")
      .map((m) => ("texto" in m ? m.texto : ""));
    expect(ultimo?.slice(-3)).toEqual(["hola", "tenés turno?", "para el lunes"]);
    expect(textosEnviados()).toHaveLength(1);
  });

  it("un mensaje que llega mientras el bot piensa se contesta DESPUÉS, nunca en paralelo, y en orden", {
    timeout: 30_000,
  }, async () => {
    const t = await crearTenant();
    esperaLlm = 200;
    guion = ["Respuesta 1", "Respuesta 2"];
    const a = await entrante(t, { contenido: "primero" });
    await sistema.encolarAtender(a.payload);
    await esperar(async () => concurrentes > 0);
    const b = await entrante(t, { contenido: "segundo" });
    await sistema.encolarAtender(b.payload);
    await esperar(async () => textosEnviados().length === 2, 15_000);
    expect(textosEnviados()).toEqual(["Respuesta 1", "Respuesta 2"]);
    expect(maxConcurrentes).toBe(1);
    // La segunda solicitud ya conoce la primera respuesta.
    const roles = llm.solicitudes[1]?.mensajes.map((m) => m.rol);
    expect(roles).toContain("asistente");
  });

  it("conversaciones distintas sí avanzan en paralelo", { timeout: 30_000 }, async () => {
    const t = await crearTenant();
    esperaLlm = 300;
    guion = () => "ok";
    const a = await entrante(t, { telefono: TEL_A });
    const b = await entrante(t, { telefono: TEL_B });
    await sistema.encolarAtender(a.payload);
    await sistema.encolarAtender(b.payload);
    await esperar(async () => textosEnviados().length === 2, 15_000);
    expect(maxConcurrentes).toBe(2);
  });
});

describe("conversación en humano (S6)", () => {
  it("no contesta, no llama al modelo y los entrantes quedan atendidos", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    await derivarConversacion(workerDb, {
      conversacionId: a.conversacionId,
      motivo: "pidio_persona",
      ahora: reloj,
    });
    expect(await atender(a.payload)).toBe("humano");
    expect(llm.solicitudes).toHaveLength(0);
    expect(wa.outbox).toEqual([]);
    expect(await salientes(a.conversacionId)).toEqual([]);
    expect(
      await q("select 1 from mensaje where conversacion_id = $1 and atendido_at is null", [
        a.conversacionId,
      ]),
    ).toHaveLength(0);
  });

  it("por el webhook: un mensaje con la conversación en humano no encola nada ni queda pendiente al devolver el control", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    await derivarConversacion(workerDb, {
      conversacionId: a.conversacionId,
      motivo: "x",
      ahora: reloj,
    });
    await q("update mensaje set atendido_at = now() where id = $1", [a.mensajeId]);
    await entregar(t, mensajeWa(t, { texto: "¿hola? ¿alguien?" }));
    await new Promise((r) => setTimeout(r, 200));
    expect(wa.outbox).toEqual([]);
    expect(
      await q(
        "select 1 from mensaje where conversacion_id = $1 and direccion = 'entrante' and atendido_at is null",
        [a.conversacionId],
      ),
    ).toHaveLength(0);
  });

  it("carrera: la persona toma la conversación mientras el bot piensa → el bot NO escribe", async () => {
    const t = await crearTenant();
    esperaLlm = 300;
    guion = ["Esto no debería salir"];
    const a = await entrante(t);
    const trabajo = atender(a.payload);
    await esperar(async () => concurrentes > 0);
    await tomarConversacion(
      appDb,
      { usuarioId: t.owner, negocioId: t.negocioId },
      { conversacionId: a.conversacionId, ahora: reloj },
    );
    await trabajo;
    expect(wa.outbox).toEqual([]);
    expect(
      await q("select 1 from mensaje where conversacion_id = $1 and autor = 'bot'", [
        a.conversacionId,
      ]),
    ).toHaveLength(0);
    expect(
      await q(
        "select 1 from mensaje where conversacion_id = $1 and direccion = 'entrante' and atendido_at is null",
        [a.conversacionId],
      ),
    ).toHaveLength(0);
  });

  it("derivarAPersona: la despedida sale y recién después la conversación pasa a humano", async () => {
    const t = await crearTenant();
    guion = [
      {
        llamadas: [
          { nombre: "derivarAPersona", args: { motivo: "quiere hablar con una persona" } },
        ],
      },
      "Dale, le paso tu consulta a una persona del equipo.",
    ];
    const a = await entrante(t, { contenido: "quiero hablar con alguien" });
    expect(await atender(a.payload)).toBe("respondido");
    expect(textosEnviados()).toEqual([TEXTO_DERIVACION]);
    expect(
      (
        await q("select estado, derivada_motivo from conversacion where id = $1", [
          a.conversacionId,
        ])
      )[0],
    ).toEqual({
      estado: "humano",
      derivada_motivo: "bot_derivo",
    });
    // Ya derivada: el siguiente mensaje no lo contesta el bot.
    const b = await entrante(t, { contenido: "gracias" });
    expect(await atender(b.payload)).toBe("humano");
    expect(textosEnviados()).toHaveLength(1);
  });
});

describe("audios (S7)", () => {
  it("se descarga (con tope), se transcribe, la transcripción queda como texto del mensaje y el bot la contesta", async () => {
    const t = await crearTenant();
    wa.registrarMedia("media-1", new Uint8Array([1, 2, 3, 4]), "audio/ogg; codecs=opus");
    guion = ["Dale, te busco horario para el lunes."];
    const ev = {
      tipo: "mensaje",
      de: sinMas(TEL_A),
      waMessageId: `wamid.${randomUUID()}`,
      timestamp: reloj,
      tipoMensaje: "audio",
      mediaId: "media-1",
      mime: "audio/ogg; codecs=opus",
      phoneNumberId: t.phoneNumberId,
    } as EventoWhatsApp;
    await entregar(t, ev);
    await esperar(async () => textosEnviados().length === 1);
    const [m] = await q(
      "select tipo, contenido from mensaje where direccion = 'entrante' and negocio_id = $1",
      [t.negocioId],
    );
    expect(m).toEqual({ tipo: "audio", contenido: "quiero un turno para el lunes" });
    expect(stt.llamadas).toEqual([{ bytes: 4, mime: "audio/ogg" }]);
    const vistoPorElModelo = JSON.stringify(llm.solicitudes[0]?.mensajes);
    expect(vistoPorElModelo).toContain("quiero un turno para el lunes");
    // Nunca se loguea ni el audio ni lo que dijo.
    expect(textoLogs()).not.toContain("quiero un turno");
    expect(textoLogs()).not.toContain("media-1");
  });

  it("un audio que no se puede escuchar (demasiado grande) se contesta con un pedido de texto y no llama al modelo", async () => {
    const t = await crearTenant();
    wa.registrarMedia("grande", new Uint8Array(70_000), "audio/ogg");
    const a = await entrante(t, { tipo: "audio", contenido: null });
    expect(await atender({ ...a.payload, media: { id: "grande", mime: "audio/ogg" } })).toBe(
      "respondido",
    );
    expect(textosEnviados()).toEqual([TEXTO_AUDIO_ILEGIBLE]);
    expect(llm.solicitudes).toHaveLength(0);
    expect(stt.llamadas).toHaveLength(0);
  });

  it("un fallo transitorio de la transcripción reintenta (sin contestar) y recién en el último intento pide texto", async () => {
    const t = await crearTenant();
    wa.registrarMedia("m", new Uint8Array([1]), "audio/ogg");
    const mal = {
      ...stt,
      transcribir: async () => {
        throw new Error("red");
      },
    };
    deps = { ...deps, stt: mal as never };
    const a = await entrante(t, { tipo: "audio", contenido: null });
    const p = { ...a.payload, media: { id: "m", mime: "audio/ogg" } };
    await expect(atender(p, false)).rejects.toThrow("audio_reintento");
    expect(wa.outbox).toEqual([]);
    expect(await atender(p, true)).toBe("respondido");
    expect(textosEnviados()).toEqual([TEXTO_AUDIO_ILEGIBLE]);
  });

  it("las imágenes y otros tipos reciben un aviso fijo, sin modelo", async () => {
    const t = await crearTenant();
    const a = await registrarMensajeEntrante(workerDb, {
      negocioId: t.negocioId,
      telefono: TEL_A,
      waMessageId: "wamid.img",
      tipo: "otro",
      contenido: null,
      ahora: reloj,
    });
    await atender({
      negocioId: t.negocioId,
      conversacionId: a.conversacionId,
      mensajeId: a.mensajeId,
    });
    expect(textosEnviados()).toHaveLength(1);
    expect(llm.solicitudes).toHaveLength(0);
  });
});

describe("el ejecutor de tools solo toca lo del cliente de la conversación (S4, L4)", () => {
  async function dosClientesConTurno(t: Tenant) {
    const a = await entrante(t, { telefono: TEL_A });
    const b = await entrante(t, { telefono: TEL_B });
    const usuarioId = await asegurarUsuarioBot(workerDb, t.negocioId);
    const ctx = { usuarioId, negocioId: t.negocioId };
    const delB = await reservarConSena(appDb, ctx, {
      servicioId: t.corte,
      profesionalId: t.profesional,
      inicio: local(LUNES, "11:00"),
      cliente: { nombre: "Beto", telefono: TEL_B },
      clienteId: b.clienteId,
      ahora: reloj,
    });
    await pagarTurno(t, delB.turno.id);
    return { a, b, ctx, turnoDeB: delB.turno.id };
  }

  async function ejecutorDe(
    t: Tenant,
    a: { clienteId: string; conversacionId: string },
    ctx: { usuarioId: string },
  ) {
    const { leerConfig, leerCatalogoBot } = await import("@turnia/db");
    const c = { usuarioId: ctx.usuarioId, negocioId: t.negocioId };
    return crearEjecutor(deps, {
      negocioId: t.negocioId,
      usuarioBotId: ctx.usuarioId,
      conversacionId: a.conversacionId,
      clienteId: a.clienteId,
      telefono: TEL_A,
      nombre: "Cecilia",
      config: (await leerConfig(appDb, c)).config,
      catalogo: await leerCatalogoBot(appDb, c),
    });
  }

  it("cancelar el turno de otro cliente (con su id) → turno_no_encontrado y el turno sigue reservado", async () => {
    const t = await crearTenant();
    const { a, ctx, turnoDeB } = await dosClientesConTurno(t);
    const { ejecutor } = await ejecutorDe(t, a, ctx);
    const r = await ejecutor.ejecutar({ nombre: "cancelarTurno", args: { turnoId: turnoDeB } });
    expect(r).toMatchObject({ ok: false, codigo: "turno_no_encontrado" });
    expect((await q("select estado from turno where id = $1", [turnoDeB]))[0]?.estado).toBe(
      "reservado",
    );
  });

  it("reprogramar el turno de otro cliente → turno_no_encontrado; sin turnoId y sin turnos propios también", async () => {
    const t = await crearTenant();
    const { a, ctx, turnoDeB } = await dosClientesConTurno(t);
    const { ejecutor } = await ejecutorDe(t, a, ctx);
    expect(
      await ejecutor.ejecutar({
        nombre: "reprogramarTurno",
        args: { turnoId: turnoDeB, nuevoInicio: `${LUNES}T15:00` },
      }),
    ).toMatchObject({ ok: false, codigo: "turno_no_encontrado" });
    expect(await ejecutor.ejecutar({ nombre: "cancelarTurno", args: {} })).toMatchObject({
      ok: false,
      codigo: "turno_no_encontrado",
    });
    expect(
      await ejecutor.ejecutar({
        nombre: "reprogramarTurno",
        args: { nuevoInicio: `${LUNES}T15:00` },
      }),
    ).toMatchObject({ ok: false, codigo: "turno_no_encontrado" });
    const [f] = await q("select inicio, estado from turno where id = $1", [turnoDeB]);
    expect(f?.estado).toBe("reservado");
    expect(new Date(f?.inicio as string)).toEqual(local(LUNES, "11:00"));
  });

  it("un turno de OTRO negocio tampoco se alcanza", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    const { a, ctx } = await dosClientesConTurno(t);
    const x = await entrante(otro, { telefono: TEL_B });
    const uOtro = await asegurarUsuarioBot(workerDb, otro.negocioId);
    const ajeno = await reservarConSena(
      appDb,
      { usuarioId: uOtro, negocioId: otro.negocioId },
      {
        servicioId: otro.corte,
        profesionalId: otro.profesional,
        inicio: local(LUNES, "12:00"),
        cliente: { nombre: "X", telefono: TEL_B },
        clienteId: x.clienteId,
        ahora: reloj,
      },
    );
    const { ejecutor } = await ejecutorDe(t, a, ctx);
    expect(
      await ejecutor.ejecutar({ nombre: "cancelarTurno", args: { turnoId: ajeno.turno.id } }),
    ).toMatchObject({ ok: false, codigo: "turno_no_encontrado" });
    expect((await q("select estado from turno where id = $1", [ajeno.turno.id]))[0]?.estado).toBe(
      "pendiente_sena",
    );
  });

  it("sus propios turnos sí: reprograma uno reservado, cancela otro (con y sin id) y deriva a una persona", async () => {
    const t = await crearTenant();
    const a = await entrante(t, { telefono: TEL_A });
    const usuarioId = await asegurarUsuarioBot(workerDb, t.negocioId);
    const ctx = { usuarioId, negocioId: t.negocioId };
    const mio = await reservarConSena(appDb, ctx, {
      servicioId: t.corte,
      profesionalId: t.profesional,
      inicio: local(LUNES, "11:00"),
      cliente: { nombre: "Cecilia", telefono: TEL_A },
      clienteId: a.clienteId,
      ahora: reloj,
    });
    await pagarTurno(t, mio.turno.id);
    const { ejecutor, estado } = await ejecutorDe(t, a, ctx);
    const r = await ejecutor.ejecutar({
      nombre: "reprogramarTurno",
      args: { nuevoInicio: `${LUNES}T15:00` },
    });
    expect(r).toMatchObject({ ok: true, datos: { inicio: `${LUNES}T15:00`, estado: "reservado" } });
    expect(estado.huboEscrituras).toBe(true);
    const c = await ejecutor.ejecutar({ nombre: "cancelarTurno", args: {} });
    expect(c).toMatchObject({ ok: true, datos: { cancelado: true } });
    expect(
      await ejecutor.ejecutar({ nombre: "derivarAPersona", args: { motivo: "x" } }),
    ).toMatchObject({ ok: true });
    expect(estado.derivar).toBe(true);
  });

  it("consultarDisponibilidad devuelve horarios locales libres y sin_disponibilidad cuando no hay; consultarInfo sale de la config", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    const usuarioId = await asegurarUsuarioBot(workerDb, t.negocioId);
    const { ejecutor } = await ejecutorDe(t, a, { usuarioId });
    const r = await ejecutor.ejecutar({
      nombre: "consultarDisponibilidad",
      args: { servicio: "Corte", desde: LUNES },
    });
    expect(r).toMatchObject({
      ok: true,
      datos: { servicio: "Corte", dias: [{ fecha: LUNES, dia: "lunes" }] },
    });
    expect(JSON.stringify(r.datos)).toContain("10:00");
    expect(
      await ejecutor.ejecutar({
        nombre: "consultarDisponibilidad",
        args: { servicio: "Corte", desde: "2030-01-12" },
      }),
    ).toMatchObject({ ok: false, codigo: "sin_disponibilidad" });
    expect(
      await ejecutor.ejecutar({
        nombre: "consultarDisponibilidad",
        args: { servicio: "Masajes", desde: LUNES },
      }),
    ).toMatchObject({ ok: false, codigo: "servicio_no_encontrado" });
    expect(
      await ejecutor.ejecutar({ nombre: "consultarInfo", args: { tema: "direccion" } }),
    ).toMatchObject({ ok: true, datos: { direccion: "Av. Siempreviva 742" } });
  });

  it("reservar un horario ocupado → horario_ocupado", async () => {
    const t = await crearTenant();
    const { a, ctx } = await dosClientesConTurno(t);
    const { ejecutor } = await ejecutorDe(t, a, ctx);
    const r = await ejecutor.ejecutar({
      nombre: "reservarTurno",
      args: { servicio: "corte", profesional: "ana", inicio: `${LUNES}T11:00` },
    });
    expect(r).toMatchObject({ ok: false, codigo: "horario_ocupado" });
  });
});

describe("reserva con seña: el link va como mensaje propio (S2, S3, S4)", () => {
  it("reserva → texto del bot + link en un SEGUNDO mensaje; el modelo nunca ve el link", async () => {
    const t = await crearTenant();
    linkAutomatico = true;
    guion = reservaLlm();
    const a = await entrante(t, { contenido: "dale, el de las 10" });
    expect(await atender(a.payload)).toBe("respondido");
    expect(wa.outbox.map((e) => e.tipo)).toEqual(["texto", "texto"]);
    expect(textosEnviados()[0]).toBe(
      "Dale, te dejé el turno reservado. Te mando el link para abonar la seña.",
    );
    expect(textosEnviados()[0]).not.toContain("http");
    expect(textosEnviados()[1]).toBe(`Para confirmarlo, aboná la seña de $3.000 acá: ${LINK_MP}`);
    const filas = await salientes(a.conversacionId);
    expect(filas.map((f) => f.tipo)).toEqual(["texto", "link_sena"]);
    expect(filas.map((f) => f.estado_envio)).toEqual(["enviado", "enviado"]);
    expect(JSON.stringify(llm.solicitudes)).not.toContain("mercadopago");
    const [turno] = await q("select estado, cliente_id from turno where negocio_id = $1", [
      t.negocioId,
    ]);
    expect(turno).toMatchObject({ estado: "pendiente_sena", cliente_id: a.clienteId });
    expect(linksPedidos).toHaveLength(1);
  });

  it("si el link todavía no existe (link_pendiente): sale solo el texto, se detecta y el link llega después, una vez", async () => {
    const t = await crearTenant();
    guion = reservaLlm();
    const a = await entrante(t);
    expect(await atender(a.payload)).toBe("respondido");
    expect(textosEnviados()).toHaveLength(1);
    expect(logs.map((l) => l.evento)).toContain("wa.reserva_sin_link_enviado");
    const [pago] = await q("select id, turno_id from pago where negocio_id = $1", [t.negocioId]);
    const pagoId = pago?.id as string;
    // El job de aviso espera a que exista el link (reintenta, no manda nada).
    await expect(
      enviarLinkSena(deps, { negocioId: t.negocioId, pagoId }, async (_c, fn) => fn()),
    ).rejects.toThrow("link_aun_no");
    expect(textosEnviados()).toHaveLength(1);

    // `crear-link-sena` guarda el link y dispara el aviso (hook real de pagos).
    const falsoMp = crearProveedorPagosFalso();
    const depsLink = {
      db: workerDb,
      proveedor: falsoMp,
      clave: CLAVE_PAGOS,
      ahora: () => reloj,
      log,
      notificationUrl: "https://turnia.example/webhooks/mercadopago",
      avisos: sistema.avisosDePagos,
    };
    expect(await crearLinkSena(depsLink, { negocioId: t.negocioId, pagoId })).toBe("creado");
    await esperar(async () => textosEnviados().length === 2);
    expect(textosEnviados()[1]).toMatch(
      /^Para confirmarlo, aboná la seña de \$3\.000 acá: https:\/\//,
    );
    // Un segundo aviso (crear-link repetido, barrido) no lo manda de nuevo.
    expect(await crearLinkSena(depsLink, { negocioId: t.negocioId, pagoId })).toBe("ya_tenia_link");
    expect(
      await enviarLinkSena(deps, { negocioId: t.negocioId, pagoId }, async (_c, fn) => fn()),
    ).toBe("ya_enviado");
    await new Promise((r) => setTimeout(r, 200));
    expect(textosEnviados()).toHaveLength(2);
    expect((await salientes(a.conversacionId)).map((f) => f.tipo)).toEqual(["texto", "link_sena"]);
  });

  it("el link en línea y el aviso tardío comparten la clave: nunca salen dos links", async () => {
    const t = await crearTenant();
    linkAutomatico = true;
    guion = reservaLlm();
    const a = await entrante(t);
    await atender(a.payload);
    const [pago] = await q("select id from pago where negocio_id = $1", [t.negocioId]);
    expect(
      await enviarLinkSena(
        deps,
        { negocioId: t.negocioId, pagoId: pago?.id as string },
        async (_c, fn) => fn(),
      ),
    ).toBe("ya_enviado");
    expect(textosEnviados()).toHaveLength(2);
  });

  it("sin cuenta de Mercado Pago (link_error) no hay forma de pagar: no se retiene el horario ni se promete un link", async () => {
    const t = await crearTenant();
    await q("delete from mp_cuenta where negocio_id = $1", [t.negocioId]);
    // El link nunca llegará: la reserva se cancela y el modelo recibe error_interno.
    deps = {
      ...deps,
      encolarLinkSena: async (p) => {
        await q("update pago set link_error = 'mp_no_conectado' where id = $1", [p.pagoId]);
      },
    };
    guion = [...reservaLlm().slice(0, 1), "Uy, no pude reservarlo. Le aviso a una persona."];
    const a = await entrante(t);
    await atender(a.payload);
    expect(
      (await q("select estado from turno where negocio_id = $1", [t.negocioId]))[0]?.estado,
    ).toBe("cancelado");
    expect(textosEnviados()).toEqual(["Uy, no pude reservarlo. Le aviso a una persona."]);
  });
});

describe("seña acreditada → «✅ Listo» (S2)", () => {
  async function reservarYPagar(t: Tenant, ultimoMensajeAt?: Date) {
    const a = await entrante(t, {
      contenido: "reservame",
      ...(ultimoMensajeAt ? { ahora: ultimoMensajeAt } : {}),
    });
    const usuarioId = await asegurarUsuarioBot(workerDb, t.negocioId);
    const { turno, pago } = await reservarConSena(
      appDb,
      { usuarioId, negocioId: t.negocioId },
      {
        servicioId: t.corte,
        profesionalId: t.profesional,
        inicio: local("2030-01-11", "15:30"),
        cliente: { nombre: "Cecilia", telefono: TEL_A },
        clienteId: a.clienteId,
        ahora: reloj,
      },
    );
    if (!pago) throw new Error("se esperaba un pago");
    return { a, turno, pago };
  }

  async function pagoAprobado(t: Tenant, turnoId: string) {
    const falso: ProveedorPagosFalso = crearProveedorPagosFalso();
    const link = await falso.crearLinkDePago({
      accessToken: "x",
      turnoId,
      negocioNombre: "N",
      servicio: "Corte",
      monto: 3000,
      venceAt: min(AHORA, 30),
      notificationUrl: "https://turnia.invalid/webhooks/mercadopago",
      externalReference: referenciaExterna(t.negocioId, turnoId),
      idempotencyKey: randomUUID(),
    });
    const paymentId = falso.simularPago(link.preferenciaId, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);
    const depsPago = {
      db: workerDb,
      proveedor: falso,
      clave: CLAVE_PAGOS,
      ahora: () => reloj,
      log,
      avisos: sistema.avisosDePagos,
    };
    return procesarPago(depsPago, {
      eventoId: randomUUID(),
      paymentId,
      userId: t.mpUserId,
      intento: 0,
    });
  }

  it("el pago confirmado dispara el mensaje dentro de la ventana, una sola vez", async () => {
    const t = await crearTenant();
    const { a, turno } = await reservarYPagar(t);
    expect(await pagoAprobado(t, turno.id)).toBe("confirmado");
    await esperar(async () => textosEnviados().length === 1);
    expect(textosEnviados()[0]).toBe("✅ Listo, viernes 15:30. ¡Te esperamos!");
    expect(
      await enviarConfirmacion(
        deps,
        { negocioId: t.negocioId, turnoId: turno.id },
        async (_c, fn) => fn(),
      ),
    ).toBe("ya_enviado");
    await new Promise((r) => setTimeout(r, 150));
    expect(textosEnviados()).toHaveLength(1);
    expect((await salientes(a.conversacionId))[0]).toMatchObject({
      autor: "sistema",
      tipo: "texto",
      estado_envio: "enviado",
    });
  });

  it("fuera de la ventana de 24 h: con plantilla aprobada se manda la plantilla; sin ella NO se manda texto libre", async () => {
    const t = await crearTenant();
    const { a, turno } = await reservarYPagar(t, new Date(reloj.getTime() - 25 * 3_600_000));
    await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: "mp-1",
      monto: 3000,
      ahora: min(AHORA, 5),
    });
    // Sin plantilla configurada: nada de texto libre, y el motivo queda logueado.
    expect(
      await enviarConfirmacion(
        deps,
        { negocioId: t.negocioId, turnoId: turno.id },
        async (_c, fn) => fn(),
      ),
    ).toBe("omitido");
    expect(wa.outbox).toEqual([]);
    expect(logs.map((l) => l.evento)).toContain("wa.fuera_de_ventana_sin_plantilla");
    expect(await salientes(a.conversacionId)).toEqual([]);

    // Con plantilla aprobada.
    deps = { ...deps, plantillas: { idioma: "es_AR", turnoConfirmado: "turno_confirmado" } };
    expect(
      await enviarConfirmacion(
        deps,
        { negocioId: t.negocioId, turnoId: turno.id },
        async (_c, fn) => fn(),
      ),
    ).toBe("enviado");
    expect(wa.outbox).toHaveLength(1);
    expect(wa.outbox[0]).toMatchObject({
      tipo: "plantilla",
      nombre: "turno_confirmado",
      idioma: "es_AR",
      para: sinMas(TEL_A),
      componentes: [
        {
          type: "body",
          parameters: [
            { type: "text", text: "Corte" },
            { type: "text", text: expect.stringContaining("15:30") },
          ],
        },
      ],
    });
    expect((await salientes(a.conversacionId))[0]).toMatchObject({
      tipo: "plantilla",
      estado_envio: "enviado",
    });
  });

  it("si el turno no está reservado (la seña no se acreditó) no se confirma nada", async () => {
    const t = await crearTenant();
    const { turno } = await reservarYPagar(t);
    expect(
      await enviarConfirmacion(
        deps,
        { negocioId: t.negocioId, turnoId: turno.id },
        async (_c, fn) => fn(),
      ),
    ).toBe("no_pendiente");
    expect(wa.outbox).toEqual([]);
  });

  it("con una persona a cargo, la confirmación igual sale (aviso del sistema) y se ve en la bandeja", async () => {
    const t = await crearTenant();
    const { a, turno } = await reservarYPagar(t);
    await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: "mp-2",
      monto: 3000,
      ahora: min(AHORA, 5),
    });
    const ctx = { usuarioId: t.owner, negocioId: t.negocioId };
    await tomarConversacion(appDb, ctx, { conversacionId: a.conversacionId, ahora: reloj });
    expect(
      await enviarConfirmacion(
        deps,
        { negocioId: t.negocioId, turnoId: turno.id },
        async (_c, fn) => fn(),
      ),
    ).toBe("enviado");
    expect(textosEnviados()).toEqual(["✅ Listo, viernes 15:30. ¡Te esperamos!"]);
    expect((await salientes(a.conversacionId))[0]).toMatchObject({
      autor: "sistema",
      tipo: "texto",
      estado_envio: "enviado",
      clave_envio: `confirmacion-${turno.id}`,
    });
    // La bandeja (panel) lo ve.
    const detalle = await obtenerConversacion(appDb, ctx, a.conversacionId, { limiteMensajes: 50 });
    expect(detalle?.mensajes.map((m) => m.autor)).toContain("sistema");
    // Y es idempotente.
    expect(
      await enviarConfirmacion(
        deps,
        { negocioId: t.negocioId, turnoId: turno.id },
        async (_c, fn) => fn(),
      ),
    ).toBe("ya_enviado");
    expect(textosEnviados()).toHaveLength(1);
  });

  it("con una persona a cargo, el link de la seña igual sale; el chat del bot sigue bloqueado", async () => {
    const t = await crearTenant();
    const { a, pago } = await reservarYPagar(t);
    await registrarLinkDePago(workerDb, {
      pagoId: pago.id,
      preferenciaId: "pref-h",
      link: LINK_MP,
      ahora: reloj,
    });
    await derivarConversacion(workerDb, {
      conversacionId: a.conversacionId,
      motivo: "x",
      ahora: reloj,
    });
    expect(
      await enviarLinkSena(deps, { negocioId: t.negocioId, pagoId: pago.id }, async (_c, fn) =>
        fn(),
      ),
    ).toBe("enviado");
    expect(textosEnviados()).toEqual([`Para confirmarlo, aboná la seña de $3.000 acá: ${LINK_MP}`]);
    expect((await salientes(a.conversacionId))[0]).toMatchObject({
      autor: "sistema",
      tipo: "link_sena",
      clave_envio: `link-${pago.id}`,
    });
    // El bot NO contesta el chat mientras la persona tiene la conversación.
    const b = await entrante(t, { contenido: "gracias" });
    expect(await atender(b.payload)).toBe("humano");
    expect(llm.solicitudes).toHaveLength(0);
    expect(textosEnviados()).toHaveLength(1);
    const conv = (await leerConversacionParaBot(workerDb, a.conversacionId)) as NonNullable<
      Awaited<ReturnType<typeof leerConversacionParaBot>>
    >;
    expect(
      await enviarMensajeBot(deps, {
        conv,
        tipo: "texto",
        texto: "chat del bot",
        claveEnvio: "chat-1",
      }),
    ).toEqual({ estado: "omitido", motivo: "humano" });
    expect(textosEnviados()).toHaveLength(1);
  });

  it("fuera de la ventana y con una persona a cargo: el aviso del sistema usa la plantilla (o nada)", async () => {
    const t = await crearTenant();
    const { a, turno } = await reservarYPagar(t, new Date(reloj.getTime() - 25 * 3_600_000));
    await confirmarPago(workerDb, {
      negocioId: t.negocioId,
      turnoId: turno.id,
      mpPaymentId: "mp-3",
      monto: 3000,
      ahora: min(AHORA, 5),
    });
    await derivarConversacion(workerDb, {
      conversacionId: a.conversacionId,
      motivo: "x",
      ahora: reloj,
    });
    const job = { negocioId: t.negocioId, turnoId: turno.id };
    expect(await enviarConfirmacion(deps, job, async (_c, fn) => fn())).toBe("omitido");
    expect(wa.outbox).toEqual([]);
    deps = { ...deps, plantillas: { idioma: "es_AR", turnoConfirmado: "turno_confirmado" } };
    expect(await enviarConfirmacion(deps, job, async (_c, fn) => fn())).toBe("enviado");
    expect(wa.outbox[0]).toMatchObject({ tipo: "plantilla", nombre: "turno_confirmado" });
    expect((await salientes(a.conversacionId))[0]).toMatchObject({
      autor: "sistema",
      tipo: "plantilla",
    });
  });
});

describe("envíos idempotentes y reintentos (riesgo 4)", () => {
  it("un fallo transitorio de WhatsApp deja la respuesta pendiente; el reintento la envía UNA vez (sin volver a llamar al modelo)", async () => {
    const t = await crearTenant();
    guion = ["Hola, ¿en qué te ayudo?"];
    const a = await entrante(t);
    wa.fallarCon("red", ["enviarTexto"]);
    await expect(atender(a.payload)).rejects.toThrow("wa_red");
    expect(wa.outbox).toEqual([]);
    expect((await salientes(a.conversacionId))[0]).toMatchObject({
      estado_envio: "pendiente",
      contenido: "Hola, ¿en qué te ayudo?",
    });
    wa.fallarCon(null);
    expect(await atender(a.payload)).toBe("sin_pendientes");
    expect(textosEnviados()).toEqual(["Hola, ¿en qué te ayudo?"]);
    expect(llm.solicitudes).toHaveLength(1);
    // Un tercer intento ya no manda nada.
    await atender(a.payload);
    expect(textosEnviados()).toHaveLength(1);
    expect((await salientes(a.conversacionId))[0]?.estado_envio).toBe("enviado");
  });

  it("enviar dos veces la misma clave manda un solo mensaje y deja uno solo guardado", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    const { leerConversacionParaBot } = await import("@turnia/db");
    const conv = (await leerConversacionParaBot(workerDb, a.conversacionId)) as NonNullable<
      Awaited<ReturnType<typeof leerConversacionParaBot>>
    >;
    const envio = { conv, tipo: "texto" as const, texto: "uno", claveEnvio: "clave-x" };
    expect((await enviarMensajeBot(deps, envio)).estado).toBe("enviado");
    expect((await enviarMensajeBot(deps, { ...envio, texto: "otro texto" })).estado).toBe(
      "ya_enviado",
    );
    expect(textosEnviados()).toEqual(["uno"]);
    expect(await q("select 1 from mensaje where clave_envio = 'clave-x'")).toHaveLength(1);
  });

  it("dos jobs distintos que quieren mandar el MISMO link a la vez (candado por conversación) lo mandan una vez", async () => {
    const t = await crearTenant();
    linkAutomatico = true;
    guion = reservaLlm();
    const a = await entrante(t);
    // La reserva sin esperar el link en línea: el link existirá después y nadie lo mandó todavía.
    deps.esperaLinkMs = 0;
    linkAutomatico = false;
    await atender(a.payload);
    const [pago] = await q("select id from pago where negocio_id = $1", [t.negocioId]);
    const pagoId = pago?.id as string;
    await registrarLinkDePago(workerDb, {
      pagoId,
      preferenciaId: "pref-1",
      link: LINK_MP,
      ahora: reloj,
    });
    for (const jobId of ["aviso-1", "aviso-2", "aviso-3"]) {
      await sistema.queue.add(
        "enviar-link-sena",
        { negocioId: t.negocioId, pagoId },
        { jobId, attempts: 3, backoff: { type: "exponential", delay: 20 } },
      );
    }
    await esperar(async () => textosEnviados().length === 2);
    await new Promise((r) => setTimeout(r, 400));
    expect(textosEnviados().filter((x) => x.includes(LINK_MP))).toHaveLength(1);
    expect(
      await q("select 1 from mensaje where clave_envio = $1", [`link-${pagoId}`]),
    ).toHaveLength(1);
  });

  it("un error permanente de WhatsApp (token inválido) deja el mensaje fallido y no reintenta", async () => {
    const t = await crearTenant();
    guion = ["hola"];
    wa.fallarCon("token_invalido", ["enviarTexto"]);
    const a = await entrante(t);
    expect(await atender(a.payload)).toBe("respondido");
    expect((await salientes(a.conversacionId))[0]).toMatchObject({ estado_envio: "fallido" });
    expect(logs.find((l) => l.evento === "wa.envio_fallido_permanente")?.datos).toMatchObject({
      codigo: "token_invalido",
    });
  });

  it("el token se descifra con WHATSAPP_TOKENS_KEY: con otra clave el envío falla sin filtrar nada", async () => {
    const t = await crearTenant();
    deps = { ...deps, clave: new Uint8Array(randomBytes(32)) };
    guion = ["hola"];
    const a = await entrante(t);
    await atender(a.payload);
    expect(wa.outbox).toEqual([]);
    expect((await salientes(a.conversacionId))[0]?.estado_envio).toBe("fallido");
    expect(textoLogs()).not.toContain("token-de-wa-del-negocio");
  });

  it("el bot falla (modelo caído): reintenta y en el último intento avisa y deriva a una persona", async () => {
    const t = await crearTenant();
    guion = () => {
      throw new Error("modelo caído");
    };
    const a = await entrante(t);
    await expect(atender(a.payload, false)).rejects.toThrow("bot_reintento");
    expect(wa.outbox).toEqual([]);
    expect(await atender(a.payload, true)).toBe("fallo_seguro");
    expect(textosEnviados()).toHaveLength(1);
    expect(
      (await q("select estado from conversacion where id = $1", [a.conversacionId]))[0]?.estado,
    ).toBe("humano");
  });

  it("límite por conversación: al pasarse se deriva a una persona y no se llama al modelo", async () => {
    const t = await crearTenant();
    deps = { ...deps, limites: { porConversacionHora: 1, porNegocioHora: 1000 } };
    guion = () => "ok";
    const a = await entrante(t);
    await atender(a.payload);
    const b = await entrante(t);
    expect(await atender(b.payload)).toBe("limite");
    expect(llm.solicitudes).toHaveLength(1);
    expect(
      (await q("select estado from conversacion where id = $1", [a.conversacionId]))[0]?.estado,
    ).toBe("humano");
    await conexion.del(...(await conexion.keys("bot:lim:*")));
  });
});

describe("red de seguridad (barrido) y mensajes de personas (T6)", () => {
  it("un entrante sin job (Redis caído al encolar) lo retoma el barrido y se contesta", async () => {
    const t = await crearTenant();
    guion = ["¡Hola!"];
    reloj = new Date();
    await entrante(t, { ahora: new Date(Date.now() - 120_000) });
    const r = await sistema.barrer();
    expect(r.conversaciones).toBeGreaterThanOrEqual(1);
    await esperar(async () => textosEnviados().length === 1);
  });

  it("enviar-mensaje-persona: envía lo que escribió la persona con el token del negocio y deja el estado", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    const ctx = { usuarioId: t.owner, negocioId: t.negocioId };
    await tomarConversacion(appDb, ctx, { conversacionId: a.conversacionId, ahora: reloj });
    const { mensajeId } = await responderComoPersona(appDb, ctx, {
      conversacionId: a.conversacionId,
      contenido: "Hola, soy Ana. ¿Te sirve las 10?",
      ahora: reloj,
    });
    expect(PayloadEnviarMensajePersona.parse({ negocioId: t.negocioId, mensajeId })).toBeTruthy();
    const sinCandado = async <T>(_c: string, fn: () => Promise<T>) => fn();
    expect(
      await enviarMensajePersona(deps, { negocioId: t.negocioId, mensajeId }, sinCandado),
    ).toBe("enviado");
    expect(textosEnviados()).toEqual(["Hola, soy Ana. ¿Te sirve las 10?"]);
    expect(
      (await q("select estado_envio, wa_message_id from mensaje where id = $1", [mensajeId]))[0],
    ).toMatchObject({ estado_envio: "enviado", wa_message_id: expect.stringMatching(/^wamid/) });
    // Reentregar el job no lo manda de nuevo.
    expect(
      await enviarMensajePersona(deps, { negocioId: t.negocioId, mensajeId }, sinCandado),
    ).toBe("ya_enviado");
    expect(textosEnviados()).toHaveLength(1);
  });

  it("enviar-mensaje-persona: si el cliente fue borrado (texto borrado) se cancela y no se manda", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    const ctx = { usuarioId: t.owner, negocioId: t.negocioId };
    await tomarConversacion(appDb, ctx, { conversacionId: a.conversacionId, ahora: reloj });
    const { mensajeId } = await responderComoPersona(appDb, ctx, {
      conversacionId: a.conversacionId,
      contenido: "Hola",
      ahora: reloj,
    });
    await borrarCliente(appDb, ctx, { clienteId: a.clienteId, ahora: reloj });
    const sinCandado = async <T>(_c: string, fn: () => Promise<T>) => fn();
    expect(
      await enviarMensajePersona(deps, { negocioId: t.negocioId, mensajeId }, sinCandado),
    ).toBe("omitido");
    expect(wa.outbox).toEqual([]);
    expect(
      (await q("select estado_envio from mensaje where id = $1", [mensajeId]))[0]?.estado_envio,
    ).toBe("cancelado");
  });

  it("el job de la cola enviar-mensaje-persona (contrato con apps/web) y el barrido de personas pendientes", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    const ctx = { usuarioId: t.owner, negocioId: t.negocioId };
    await tomarConversacion(appDb, ctx, { conversacionId: a.conversacionId, ahora: reloj });
    const { mensajeId } = await responderComoPersona(appDb, ctx, {
      conversacionId: a.conversacionId,
      contenido: "Te escribo desde el panel",
      ahora: reloj,
    });
    await sistema.queue.add(
      "enviar-mensaje-persona",
      { negocioId: t.negocioId, mensajeId },
      { jobId: `persona-${mensajeId}`, attempts: 6, backoff: { type: "exponential", delay: 20 } },
    );
    await esperar(async () => textosEnviados().length === 1);
    expect(textosEnviados()).toEqual(["Te escribo desde el panel"]);
  });
});

describe("borrado de cliente (S9, L3)", () => {
  it("el worker no guarda transcripciones ni audios fuera de la base: tras borrar al cliente no queda su texto en ningún mensaje", async () => {
    const t = await crearTenant();
    wa.registrarMedia("m1", new Uint8Array([9, 9]), "audio/ogg");
    const a = await entrante(t, { tipo: "audio", contenido: null });
    guion = ["ok"];
    await atender({ ...a.payload, media: { id: "m1", mime: "audio/ogg" } });
    const ctx = { usuarioId: t.owner, negocioId: t.negocioId };
    await borrarCliente(appDb, ctx, { clienteId: a.clienteId, ahora: reloj });
    expect(
      await q("select 1 from mensaje where conversacion_id = $1 and contenido is not null", [
        a.conversacionId,
      ]),
    ).toHaveLength(0);
    // Redis: los jobs solo llevan ids, nunca texto ni teléfono.
    const jobs = await sistema.queue.getJobs([
      "completed",
      "waiting",
      "delayed",
      "failed",
      "active",
    ]);
    expect(JSON.stringify(jobs.map((j) => j.data))).not.toContain("quiero un turno");
    expect(JSON.stringify(jobs.map((j) => j.data))).not.toContain("5491155550001");
  });
});

describe("los avisos nunca rompen el cobro (hooks de pagos)", () => {
  it("si el aviso falla (cola caída), crear el link y confirmar el pago siguen funcionando y se loguea solo el id", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    const usuarioId = await asegurarUsuarioBot(workerDb, t.negocioId);
    const { turno, pago } = await reservarConSena(
      appDb,
      { usuarioId, negocioId: t.negocioId },
      {
        servicioId: t.corte,
        profesionalId: t.profesional,
        inicio: local("2030-01-11", "15:30"),
        cliente: { nombre: "Cecilia", telefono: TEL_A },
        clienteId: a.clienteId,
        ahora: reloj,
      },
    );
    const caida = async () => {
      throw new Error("redis caído");
    };
    const avisos = { linkCreado: caida, pagoConfirmado: caida };
    const falsoMp = crearProveedorPagosFalso();
    const depsLink = {
      db: workerDb,
      proveedor: falsoMp,
      clave: CLAVE_PAGOS,
      ahora: () => reloj,
      log,
      notificationUrl: "https://turnia.example/webhooks/mercadopago",
      avisos,
    };
    expect(
      await crearLinkSena(depsLink, { negocioId: t.negocioId, pagoId: pago?.id as string }),
    ).toBe("creado");
    const link = await falsoMp.crearLinkDePago({
      accessToken: "x",
      turnoId: turno.id,
      negocioNombre: "N",
      servicio: "Corte",
      monto: 3000,
      venceAt: min(AHORA, 30),
      notificationUrl: "https://turnia.invalid/webhooks/mercadopago",
      externalReference: referenciaExterna(t.negocioId, turno.id),
      idempotencyKey: randomUUID(),
    });
    const paymentId = falsoMp.simularPago(link.preferenciaId, { fechaAprobacion: min(AHORA, 5) });
    reloj = min(AHORA, 6);
    expect(
      await procesarPago(
        { db: workerDb, proveedor: falsoMp, clave: CLAVE_PAGOS, ahora: () => reloj, log, avisos },
        { eventoId: randomUUID(), paymentId, userId: t.mpUserId, intento: 0 },
      ),
    ).toBe("confirmado");
    expect((await q("select estado from turno where id = $1", [turno.id]))[0]?.estado).toBe(
      "reservado",
    );
    const eventos = logs.map((l) => l.evento);
    expect(eventos).toContain("pago.aviso_link_no_encolado");
    expect(eventos).toContain("pago.aviso_confirmacion_no_encolado");
    expect(textoLogs()).not.toContain("redis caído");
  });
});

const nuncaResuelve = () => new Promise<never>(() => {});

describe("plazo de las llamadas al modelo y a la transcripción (A1)", () => {
  beforeEach(() => {
    deps.plazoIaMs = 150;
  });

  it("un modelo que nunca contesta no traba la conversación: reintenta y, en el último intento, avisa y deriva", async () => {
    const t = await crearTenant();
    deps = { ...deps, llm: { ...llm, generar: nuncaResuelve } as never };
    const a = await entrante(t);
    const t0 = Date.now();
    await expect(atender(a.payload, false)).rejects.toThrow("bot_reintento");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(wa.outbox).toEqual([]);
    expect(await atender(a.payload, true)).toBe("fallo_seguro");
    expect(textosEnviados()).toHaveLength(1);
    expect(
      (await q("select estado from conversacion where id = $1", [a.conversacionId]))[0]?.estado,
    ).toBe("humano");
  });

  it("si el modelo contesta tarde y pide una tool, la tool NO se ejecuta (nada se reserva después del plazo)", async () => {
    const t = await crearTenant();
    linkAutomatico = true;
    const reserva = reservaLlm();
    let paso = 0;
    deps = {
      ...deps,
      llm: {
        ...llm,
        generar: async () => {
          const r = reserva[paso++];
          if (paso === 1) await new Promise((res) => setTimeout(res, 400));
          return typeof r === "string"
            ? { texto: r, llamadas: [] }
            : { texto: "", llamadas: (r?.llamadas ?? []).map((l, i) => ({ id: `x${i}`, ...l })) };
        },
      } as never,
    };
    const a = await entrante(t);
    await expect(atender(a.payload, false)).rejects.toThrow("bot_reintento");
    await new Promise((r) => setTimeout(r, 700));
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(0);
  });

  it("una transcripción que nunca termina se corta: reintenta y en el último intento pide texto", async () => {
    const t = await crearTenant();
    wa.registrarMedia("m", new Uint8Array([1]), "audio/ogg");
    deps = { ...deps, stt: { ...stt, transcribir: nuncaResuelve } as never };
    const a = await entrante(t, { tipo: "audio", contenido: null });
    const p = { ...a.payload, media: { id: "m", mime: "audio/ogg" } };
    await expect(atender(p, false)).rejects.toThrow("audio_reintento");
    expect(await atender(p, true)).toBe("respondido");
    expect(textosEnviados()).toEqual([TEXTO_AUDIO_ILEGIBLE]);
  });
});

describe("pérdida del candado (A2)", () => {
  it("si el candado se pierde a mitad del turno el job NO envía nada; el siguiente intento lo rehace y se manda una sola vez", async () => {
    const t = await crearTenant();
    esperaLlm = 500;
    guion = () => "Respuesta única";
    const a = await entrante(t);
    await sistema.encolarAtender(a.payload);
    await esperar(async () => concurrentes > 0);
    await conexion.del(`bot:lock:${a.conversacionId}`);
    await esperar(async () => logs.some((l) => l.evento === "wa.job_candado_perdido"));
    expect(wa.outbox).toEqual([]);
    expect(
      await q("select 1 from mensaje where conversacion_id = $1 and direccion = 'saliente'", [
        a.conversacionId,
      ]),
    ).toHaveLength(0);
    // El segundo intento (con candado nuevo) contesta, una vez.
    await esperar(async () => textosEnviados().length === 1, 15_000);
    await new Promise((r) => setTimeout(r, 700));
    expect(textosEnviados()).toEqual(["Respuesta única"]);
    expect(
      await q("select 1 from mensaje where conversacion_id = $1 and direccion = 'saliente'", [
        a.conversacionId,
      ]),
    ).toHaveLength(1);
  }, 30_000);
});

describe("aviso tardío del link con el mensaje en línea a medio enviar (A5)", () => {
  it("un link guardado `pendiente` (el job murió antes de enviarlo) lo completa enviar-link-sena: sale una vez y queda enviado", async () => {
    const t = await crearTenant();
    guion = reservaLlm();
    linkAutomatico = true;
    const a = await entrante(t);
    wa.fallarCon("red", ["enviarTexto"]);
    // El texto y el link quedan guardados; el envío falla.
    await expect(atender(a.payload)).rejects.toThrow("wa_red");
    wa.fallarCon(null);
    const [pago] = await q("select id from pago where negocio_id = $1", [t.negocioId]);
    const pagoId = pago?.id as string;
    await registrarLinkDePago(workerDb, {
      pagoId,
      preferenciaId: `pref-x`,
      link: LINK_MP,
      ahora: reloj,
    }).catch(() => {});
    const r = await enviarLinkSena(deps, { negocioId: t.negocioId, pagoId }, async (_c, fn) =>
      fn(),
    );
    expect(["enviado", "ya_enviado"]).toContain(r);
    const filas = await q("select tipo, estado_envio from mensaje where clave_envio = $1", [
      `link-${pagoId}`,
    ]);
    expect(filas.length).toBeLessThanOrEqual(1);
    if (filas.length === 1) {
      expect(filas[0]?.estado_envio).toBe("enviado");
      expect(textosEnviados().filter((x) => x.includes(LINK_MP))).toHaveLength(1);
    }
  });

  it("directo: link guardado pendiente + enviar-link-sena → se envía (no 'ya_enviado') y queda enviado", async () => {
    const t = await crearTenant();
    const a = await entrante(t);
    const usuarioId = await asegurarUsuarioBot(workerDb, t.negocioId);
    const { pago } = await reservarConSena(
      appDb,
      { usuarioId, negocioId: t.negocioId },
      {
        servicioId: t.corte,
        profesionalId: t.profesional,
        inicio: local(LUNES, "10:00"),
        cliente: { nombre: "Cecilia", telefono: TEL_A },
        clienteId: a.clienteId,
        ahora: reloj,
      },
    );
    const pagoId = pago?.id as string;
    await registrarLinkDePago(workerDb, {
      pagoId,
      preferenciaId: "pref-p",
      link: LINK_MP,
      ahora: reloj,
    });
    const guardado = await registrarMensajeSaliente(workerDb, {
      conversacionId: a.conversacionId,
      tipo: "link_sena",
      contenido: `Para confirmarlo, aboná la seña de $3.000 acá: ${LINK_MP}`,
      ahora: reloj,
      claveEnvio: `link-${pagoId}`,
      autor: "sistema",
    });
    expect(guardado.enviar).toBe(true);
    expect(
      await enviarLinkSena(deps, { negocioId: t.negocioId, pagoId }, async (_c, fn) => fn()),
    ).toBe("enviado");
    expect(textosEnviados()).toEqual([`Para confirmarlo, aboná la seña de $3.000 acá: ${LINK_MP}`]);
    expect(
      (await q("select estado_envio from mensaje where clave_envio = $1", [`link-${pagoId}`]))[0]
        ?.estado_envio,
    ).toBe("enviado");
  });

  it("el aviso se vuelve a poder encolar aunque un job anterior con el mismo pago ya terminó (jobId no colapsa lo tardío)", async () => {
    const t = await crearTenant();
    const pagoId = randomUUID();
    await sistema.encolarAvisoLink({ negocioId: t.negocioId, pagoId });
    await sistema.encolarAvisoLink({ negocioId: t.negocioId, pagoId });
    const jobs = await sistema.queue.getJobs([
      "waiting",
      "delayed",
      "active",
      "completed",
      "failed",
    ]);
    expect(jobs.filter((j) => j.name === "enviar-link-sena").length).toBeGreaterThanOrEqual(2);
  });
});

describe("errores inesperados: nunca se guardan crudos (A6)", () => {
  it("un error de la base con el teléfono del cliente queda en failedReason y en los logs solo como código", async () => {
    const t = await crearTenant();
    const roto = {
      ...deps,
      db: {
        execute: async () => {
          throw new Error(
            `Failed query: select * from cliente where telefono = $1\nparams: +5491155550001, Cecilia`,
          );
        },
      } as never,
    };
    const otro = crearSistemaWhatsapp({
      conexion,
      nombreCola: `wa-test-${randomUUID()}`,
      deps: roto,
      reintentos: { intentos: 2, esperaMs: 20 },
      barridoMs: 60_000,
    });
    try {
      const a = await entrante(t);
      await otro.encolarAtender(a.payload);
      const fallido = await esperar(async () => {
        const jobs = await otro.queue.getJobs(["failed"]);
        return jobs.find((j) => j.attemptsMade >= 2) ?? false;
      });
      expect(fallido.failedReason).toBe("error_interno");
      expect(JSON.stringify(fallido.stacktrace ?? [])).not.toContain("5491155550001");
      expect(fallido.failedReason).not.toMatch(/Failed query|5491155550001|Cecilia/);
      expect(textoLogs()).not.toMatch(/Failed query|5491155550001|Cecilia/);
    } finally {
      await otro.close({ limpiar: true });
    }
  });
});

describe("jobs enviar-mensaje-persona falsificados no envían nada", () => {
  const sinCandado = async <T>(_c: string, fn: () => Promise<T>) => fn();

  async function personaPendiente(t: Tenant) {
    const a = await entrante(t);
    const ctx = { usuarioId: t.owner, negocioId: t.negocioId };
    await tomarConversacion(appDb, ctx, { conversacionId: a.conversacionId, ahora: reloj });
    const { mensajeId } = await responderComoPersona(appDb, ctx, {
      conversacionId: a.conversacionId,
      contenido: "mensaje legítimo",
      ahora: reloj,
    });
    return { a, mensajeId };
  }

  it("de otro negocio, mensaje del bot, mensaje del cliente, id inventado o ya enviado: no se manda nada", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    const { a, mensajeId } = await personaPendiente(t);
    // Un mensaje del bot pendiente y el entrante del cliente de ese negocio.
    guion = ["respuesta del bot"];
    wa.fallarCon("red", ["enviarTexto"]);
    const b = await entrante(t, { telefono: TEL_B });
    await expect(atender(b.payload)).rejects.toThrow();
    wa.fallarCon(null);
    const [bot] = await q("select id from mensaje where conversacion_id = $1 and autor = 'bot'", [
      b.conversacionId,
    ]);
    const forjados = [
      { negocioId: otro.negocioId, mensajeId },
      { negocioId: t.negocioId, mensajeId: bot?.id as string },
      { negocioId: t.negocioId, mensajeId: a.mensajeId },
      { negocioId: t.negocioId, mensajeId: randomUUID() },
    ];
    for (const f of forjados) {
      await expect(enviarMensajePersona(deps, f, sinCandado)).rejects.toThrow(
        "mensaje_desconocido",
      );
    }
    expect(wa.outbox).toEqual([]);
    // Ya enviado (o cancelado): tampoco se repite.
    expect(
      await enviarMensajePersona(deps, { negocioId: t.negocioId, mensajeId }, sinCandado),
    ).toBe("enviado");
    expect(
      await enviarMensajePersona(deps, { negocioId: t.negocioId, mensajeId }, sinCandado),
    ).toBe("ya_enviado");
    expect(textosEnviados()).toEqual(["mensaje legítimo"]);
    // Payloads con forma inválida los rechaza la cola sin tocar nada.
    await sistema.queue.add(
      "enviar-mensaje-persona",
      { negocioId: "x", mensajeId: "y", texto: "hola" },
      { attempts: 1 },
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(textosEnviados()).toHaveLength(1);
  });
});

describe("el código seguro empieza con una letra", () => {
  it("un mensaje que es solo un teléfono NO pasa por «código»: queda como error_interno", async () => {
    const t = await crearTenant();
    const roto = {
      ...deps,
      db: {
        execute: async () => {
          throw new Error("5491155550001");
        },
      } as never,
    };
    const otro = crearSistemaWhatsapp({
      conexion,
      nombreCola: `wa-test-${randomUUID()}`,
      deps: roto,
      reintentos: { intentos: 2, esperaMs: 20 },
      barridoMs: 60_000,
    });
    try {
      const a = await entrante(t);
      await otro.encolarAtender(a.payload);
      const fallido = await esperar(async () => {
        const jobs = await otro.queue.getJobs(["failed"]);
        return jobs.find((j) => j.attemptsMade >= 2) ?? false;
      });
      expect(fallido.failedReason).toBe("error_interno");
      expect(JSON.stringify(fallido.stacktrace ?? [])).not.toContain("5491155550001");
      expect(fallido.failedReason).not.toContain("5491155550001");
      expect(textoLogs()).not.toContain("5491155550001");
    } finally {
      await otro.close({ limpiar: true });
    }
  });
});
