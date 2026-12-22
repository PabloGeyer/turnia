import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { cuerpoWebhookDe, type EventoWhatsApp } from "@turnia/whatsapp";
import { afterEach, describe, expect, it } from "vitest";
import { createHealthServer } from "../health.js";
import { crearManejadoresWhatsapp, type PayloadAtender, WA_WEBHOOK_PATH } from "./webhook.js";

// Fase 5 · T5 (S1, S4): webhook de WhatsApp: handshake, firma, tope de cuerpo, rutas por número, idempotencia.

const SECRETO = "app-secret-de-prueba";
const VERIFY = "verify-token-de-prueba";
const NEGOCIO = "11111111-1111-4111-8111-111111111111";
const AHORA = new Date("2030-01-06T15:00:00Z");

const firmar = (cuerpo: string, secreto = SECRETO) =>
  `sha256=${createHmac("sha256", secreto).update(cuerpo).digest("hex")}`;

interface Armado {
  base: string;
  registrados: { waMessageId: string; telefono: string; tipo: string; contenido: string | null }[];
  encolados: PayloadAtender[];
  atendidos: string[];
  estados: { waMessageId: string; estado: string }[];
  logs: [string, Record<string, unknown> | undefined][];
}

let cerrar: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cerrar?.();
  cerrar = undefined;
});

async function armar(
  o: {
    appSecret?: string | undefined;
    verifyToken?: string | undefined;
    maxBytes?: number;
    negocio?: string | null;
    debeResponderBot?: boolean;
    fallarRegistro?: Error;
    fallarEncolar?: boolean;
  } = {},
): Promise<Armado> {
  const a: Armado = {
    base: "",
    registrados: [],
    encolados: [],
    atendidos: [],
    estados: [],
    logs: [],
  };
  const vistos = new Set<string>();
  const m = crearManejadoresWhatsapp({
    appSecret: "appSecret" in o ? o.appSecret : SECRETO,
    verifyToken: "verifyToken" in o ? o.verifyToken : VERIFY,
    ...(o.maxBytes === undefined ? {} : { maxBytes: o.maxBytes }),
    ahora: () => AHORA,
    negocioDe: async () => ("negocio" in o ? (o.negocio ?? null) : NEGOCIO),
    registrarEntrante: async (i) => {
      if (o.fallarRegistro) throw o.fallarRegistro;
      const duplicado = vistos.has(i.waMessageId);
      vistos.add(i.waMessageId);
      a.registrados.push({
        waMessageId: i.waMessageId,
        telefono: i.telefono,
        tipo: i.tipo,
        contenido: i.contenido,
      });
      return {
        duplicado,
        clienteId: "22222222-2222-4222-8222-222222222222",
        conversacionId: "33333333-3333-4333-8333-333333333333",
        mensajeId: `44444444-4444-4444-8444-${String(a.registrados.length).padStart(12, "0")}`,
        clienteNuevo: !duplicado,
        debeResponderBot: !duplicado && (o.debeResponderBot ?? true),
      };
    },
    marcarAtendidos: async (i) => {
      a.atendidos.push(...i.mensajeIds);
    },
    registrarEstado: async (i) => {
      a.estados.push({ waMessageId: i.waMessageId, estado: i.estado });
    },
    encolar: async (p) => {
      if (o.fallarEncolar) throw new Error("redis caído");
      a.encolados.push(p);
    },
    log: (e, d) => a.logs.push([e, d]),
  });
  const server = createHealthServer({ checkRedis: async () => {}, whatsapp: m });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cerrar = () => new Promise((resolve) => server.close(() => resolve()));
  a.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return a;
}

const texto = (id: string, de = "5491155550000", t = "hola"): EventoWhatsApp => ({
  tipo: "mensaje",
  de,
  waMessageId: id,
  timestamp: new Date(AHORA.getTime() - 2000),
  tipoMensaje: "texto",
  texto: t,
  nombrePerfil: "Cecilia",
  phoneNumberId: "100200300",
});

function post(base: string, cuerpo: string, firma: string | null = firmar(cuerpo)) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (firma !== null) headers["x-hub-signature-256"] = firma;
  return fetch(`${base}${WA_WEBHOOK_PATH}`, { method: "POST", headers, body: cuerpo });
}
const enviar = (base: string, ...eventos: EventoWhatsApp[]) => {
  const cuerpos = eventos.map((e) => cuerpoWebhookDe(e) as { entry: unknown[] });
  const cuerpo = JSON.stringify({
    object: "whatsapp_business_account",
    entry: cuerpos.flatMap((c) => c.entry),
  });
  return post(base, cuerpo);
};

describe("GET /webhooks/whatsapp (handshake de Meta)", () => {
  const verificar = (base: string, q: string) => fetch(`${base}${WA_WEBHOOK_PATH}?${q}`);

  it("con el token correcto responde 200 con el challenge en texto plano", async () => {
    const a = await armar();
    const r = await verificar(
      a.base,
      `hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1158201444`,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await r.text()).toBe("1158201444");
  });

  it.each([
    ["token incorrecto", `hub.mode=subscribe&hub.verify_token=otro&hub.challenge=123`],
    ["sin token", `hub.mode=subscribe&hub.challenge=123`],
    ["modo distinto", `hub.mode=unsubscribe&hub.verify_token=${VERIFY}&hub.challenge=123`],
    ["sin challenge", `hub.mode=subscribe&hub.verify_token=${VERIFY}`],
    [
      "challenge con markup",
      `hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=${encodeURIComponent("<script>alert(1)</script>")}`,
    ],
  ])("%s → 403 sin eco del challenge", async (_n, q) => {
    const a = await armar();
    const r = await verificar(a.base, q);
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain("123");
  });

  it.each([
    ["más corto que el real", VERIFY.slice(0, -1)],
    ["más largo que el real", `${VERIFY}x`],
    ["vacío", ""],
    ["un solo carácter", "v"],
    ["el real con espacios", ` ${VERIFY} `],
  ])("token %s → 403 (la comparación no lanza ni deja pasar)", async (_n, token) => {
    const a = await armar();
    const r = await verificar(
      a.base,
      `hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=999`,
    );
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain("999");
  });

  it("sin WA_VERIFY_TOKEN configurado falla cerrado (403), también con token vacío", async () => {
    const a = await armar({ verifyToken: undefined });
    expect(
      (await verificar(a.base, "hub.mode=subscribe&hub.verify_token=&hub.challenge=1")).status,
    ).toBe(403);
  });
});

describe("POST /webhooks/whatsapp: firma y forma", () => {
  it("sin WA_APP_SECRET falla cerrado: 503 y no procesa nada", async () => {
    const a = await armar({ appSecret: undefined });
    const r = await enviar(a.base, texto("wamid.1"));
    expect(r.status).toBe(503);
    expect(a.registrados).toEqual([]);
  });

  it.each([
    ["sin cabecera", null],
    ["firma mal formada", "sha256=zz"],
    ["firma de otro secreto", firmar("x", "otro-secreto")],
  ])("%s → 401 sin detalles y sin efectos", async (_n, firma) => {
    const a = await armar();
    const cuerpo = JSON.stringify(cuerpoWebhookDe(texto("wamid.1")));
    const r = await post(a.base, cuerpo, firma === null ? null : firma);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ status: "unauthorized" });
    expect(a.registrados).toEqual([]);
    expect(a.encolados).toEqual([]);
  });

  it("la firma se calcula sobre los bytes crudos: un JSON equivalente re-serializado no pasa", async () => {
    const a = await armar();
    const cuerpo = JSON.stringify(cuerpoWebhookDe(texto("wamid.1")));
    const firma = firmar(cuerpo);
    const r = await post(a.base, `${cuerpo} `, firma);
    expect(r.status).toBe(401);
  });

  it("un cuerpo por encima del tope → 413 sin leerlo entero ni registrar", async () => {
    const a = await armar({ maxBytes: 200 });
    const cuerpo = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [],
      x: "a".repeat(500),
    });
    const r = await post(a.base, cuerpo);
    expect(r.status).toBe(413);
    expect(a.registrados).toEqual([]);
  });

  it("un cuerpo de maxBytes+1 → 413 ANTES de registrar nada, aun con firma válida; maxBytes exactos sí se procesa", async () => {
    const a = await armar({ maxBytes: 600 });
    const base = JSON.stringify({ object: "whatsapp_business_account", entry: [], x: "" });
    const justo = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [],
      x: "a".repeat(600 - base.length),
    });
    expect(Buffer.byteLength(justo)).toBe(600);
    expect((await post(a.base, justo)).status).toBe(200);
    const demasiado = justo.replace('"x":"', '"x":"a');
    expect(Buffer.byteLength(demasiado)).toBe(601);
    const r = await post(a.base, demasiado);
    expect(r.status).toBe(413);
    expect(a.registrados).toEqual([]);
    expect(a.encolados).toEqual([]);
  });

  it("firmado pero JSON inválido o sobre ajeno → 400", async () => {
    const a = await armar();
    expect((await post(a.base, "{no es json")).status).toBe(400);
    expect((await post(a.base, JSON.stringify({ object: "page", entry: [] }))).status).toBe(400);
  });
});

describe("POST /webhooks/whatsapp: mensajes", () => {
  it("registra el mensaje con el teléfono normalizado a E.164 y encola UN job de la conversación; responde 200", async () => {
    const a = await armar();
    const r = await enviar(a.base, texto("wamid.1", "5491155550000", "  hola, ¿tenés turno?  "));
    expect(r.status).toBe(200);
    expect(a.registrados).toEqual([
      {
        waMessageId: "wamid.1",
        telefono: "+5491155550000",
        tipo: "texto",
        contenido: "hola, ¿tenés turno?",
      },
    ]);
    expect(a.encolados).toHaveLength(1);
    expect(a.encolados[0]).toMatchObject({
      negocioId: NEGOCIO,
      conversacionId: "33333333-3333-4333-8333-333333333333",
      mensajeId: expect.any(String),
    });
    expect(JSON.stringify(a.encolados)).not.toContain("hola");
    expect(JSON.stringify(a.encolados)).not.toContain("5491155550000");
  });

  it("el wa_id histórico sin el 9 se normaliza al mismo cliente", async () => {
    const a = await armar();
    await enviar(a.base, texto("wamid.1", "541155550000"));
    expect(a.registrados[0]?.telefono).toBe("+5491155550000");
  });

  it("un audio se registra sin contenido y el job lleva solo el id y el mime del audio", async () => {
    const a = await armar();
    const evento: EventoWhatsApp = {
      tipo: "mensaje",
      de: "5491155550000",
      waMessageId: "wamid.audio",
      timestamp: AHORA,
      tipoMensaje: "audio",
      mediaId: "media-9",
      mime: "audio/ogg; codecs=opus",
      phoneNumberId: "100200300",
    };
    await enviar(a.base, evento);
    expect(a.registrados[0]).toMatchObject({ tipo: "audio", contenido: null });
    expect(a.encolados[0]?.media).toEqual({ id: "media-9", mime: "audio/ogg; codecs=opus" });
  });

  it("la misma entrega dos veces (Meta reintenta) no duplica el mensaje pero re-encola con el mismo job", async () => {
    const a = await armar();
    const ev = texto("wamid.dup");
    await enviar(a.base, ev);
    const r = await enviar(a.base, ev);
    expect(r.status).toBe(200);
    expect(a.registrados.filter((x) => x.waMessageId === "wamid.dup")).toHaveLength(2);
    // Se vuelve a encolar por si el primer intento perdió el job; el jobId es el mensaje (BullMQ colapsa el duplicado).
    expect(a.encolados).toHaveLength(2);
  });

  it("con la conversación en humano no encola y marca el mensaje atendido (no se contesta al volver el bot)", async () => {
    const a = await armar({ debeResponderBot: false });
    await enviar(a.base, texto("wamid.h"));
    expect(a.encolados).toEqual([]);
    expect(a.atendidos).toHaveLength(1);
  });

  it("un número de WhatsApp que no es de ningún negocio se ignora con 200 (Meta no debe reintentar)", async () => {
    const a = await armar({ negocio: null });
    const r = await enviar(a.base, texto("wamid.x"));
    expect(r.status).toBe(200);
    expect(a.registrados).toEqual([]);
    expect(a.logs.map((l) => l[0])).toContain("wa.numero_desconocido");
  });

  it("un teléfono inválido o un texto vacío se descartan con log y no tiran el resto del lote", async () => {
    const a = await armar();
    const r = await enviar(
      a.base,
      texto("wamid.mal", "abc"),
      texto("wamid.vacio", "5491155550000", "   "),
      texto("wamid.bien", "5491155550001"),
    );
    expect(r.status).toBe(200);
    expect(a.registrados.map((x) => x.waMessageId)).toEqual(["wamid.bien"]);
  });

  it("otros tipos (imagen, sticker) se registran como 'otro' sin contenido", async () => {
    const a = await armar();
    await enviar(a.base, {
      tipo: "mensaje",
      de: "5491155550000",
      waMessageId: "wamid.img",
      timestamp: AHORA,
      tipoMensaje: "otros",
      phoneNumberId: "100200300",
    });
    expect(a.registrados[0]).toMatchObject({ tipo: "otro", contenido: null });
  });

  it("si la base o la cola fallan responde 500 para que Meta reintente (nada se pierde)", async () => {
    const a = await armar({ fallarRegistro: new Error("base caída") });
    expect((await enviar(a.base, texto("wamid.1"))).status).toBe(500);
    const b = await armar({ fallarEncolar: true });
    expect((await enviar(b.base, texto("wamid.2"))).status).toBe(500);
  });

  it("la marca de tiempo del cliente nunca es futura (ventana)", async () => {
    const a = await armar();
    await enviar(a.base, { ...texto("wamid.f"), timestamp: new Date(AHORA.getTime() + 3_600_000) });
    expect(a.registrados).toHaveLength(1);
  });
});

describe("POST /webhooks/whatsapp: estados de entrega", () => {
  it("actualiza el estado de envío por wa_message_id y no encola nada", async () => {
    const a = await armar();
    const r = await enviar(a.base, {
      tipo: "estado",
      waMessageId: "wamid.out",
      estado: "entregado",
      phoneNumberId: "100200300",
    });
    expect(r.status).toBe(200);
    expect(a.estados).toEqual([{ waMessageId: "wamid.out", estado: "entregado" }]);
    expect(a.encolados).toEqual([]);
  });

  it("un estado fallido se loguea solo con el código de Meta, sin títulos ni números", async () => {
    const a = await armar();
    await enviar(a.base, {
      tipo: "estado",
      waMessageId: "wamid.out",
      estado: "fallido",
      phoneNumberId: "100200300",
      error: { codigo: 131047, titulo: "Re-engagement message a +5491155550000" },
    });
    const log = a.logs.find((l) => l[0] === "wa.envio_fallido");
    expect(log?.[1]).toEqual({ codigoMeta: 131047 });
  });
});
