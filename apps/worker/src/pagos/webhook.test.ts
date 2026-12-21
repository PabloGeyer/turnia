import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createHealthServer } from "../health.js";
import { crearManejadorWebhook, type EventoPago, eventoIdDe, WEBHOOK_PATH } from "./webhook.js";

const SECRETO = "secreto-de-prueba";
const AHORA = Date.parse("2030-01-06T15:00:00Z");

function firmar(dataId: string, requestId: string, ts: number, secreto = SECRETO): string {
  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
  return `ts=${ts},v1=${createHmac("sha256", secreto).update(manifest).digest("hex")}`;
}

interface Armado {
  base: string;
  registrados: string[];
  encolados: EventoPago[];
}

let cerrar: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cerrar?.();
  cerrar = undefined;
});

async function armar(
  o: {
    secreto?: string | undefined;
    maxBytes?: number;
    registrar?: (
      e: EventoPago,
    ) => Promise<{ nuevo: boolean; procesado: boolean; intento?: number }>;
    encolar?: (e: EventoPago) => Promise<void>;
  } = {},
): Promise<Armado> {
  const registrados: string[] = [];
  const encolados: EventoPago[] = [];
  const manejador = crearManejadorWebhook({
    secret: "secreto" in o ? o.secreto : SECRETO,
    ahora: () => AHORA,
    ...(o.maxBytes === undefined ? {} : { maxBytes: o.maxBytes }),
    registrar:
      o.registrar ??
      (async (e) => {
        const nuevo = !registrados.includes(e.eventoId);
        registrados.push(e.eventoId);
        return { nuevo, procesado: false, intento: 0 };
      }),
    encolar:
      o.encolar ??
      (async (e) => {
        encolados.push(e);
      }),
    log: () => {},
  });
  const server = createHealthServer({ checkRedis: async () => {}, webhook: manejador });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cerrar = () => new Promise((resolve) => server.close(() => resolve()));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, registrados, encolados };
}

function post(
  base: string,
  o: {
    query?: string;
    body?: unknown;
    raw?: string;
    firma?: string | null;
    requestId?: string | null;
  } = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (o.firma !== null) headers["x-signature"] = o.firma ?? firmar("123456", "req-1", AHORA / 1000);
  if (o.requestId !== null) headers["x-request-id"] = o.requestId ?? "req-1";
  return fetch(`${base}${WEBHOOK_PATH}${o.query ?? "?data.id=123456&type=payment"}`, {
    method: "POST",
    headers,
    body:
      o.raw ??
      JSON.stringify(
        o.body ?? {
          action: "payment.updated",
          type: "payment",
          data: { id: "123456" },
          user_id: "9988",
        },
      ),
  });
}

describe(`POST ${WEBHOOK_PATH}`, () => {
  it("firma válida: 200, registra el evento y lo encola con los ids", async () => {
    const t = await armar();

    const res = await post(t.base);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(t.registrados).toEqual([eventoIdDe("123456", "req-1", "9988")]);
    expect(t.encolados).toEqual([
      {
        eventoId: eventoIdDe("123456", "req-1", "9988"),
        paymentId: "123456",
        userId: "9988",
        intento: 0,
      },
    ]);
  });

  it("el eventoId es un id seguro para la base (hex, ≤ 64) y estable", () => {
    expect(eventoIdDe("123456", "req-1", "9988")).toMatch(/^[0-9a-f]{64}$/);
    expect(eventoIdDe("123456", "req-1", "9988")).toBe(eventoIdDe("123456", "req-1", "9988"));
    expect(eventoIdDe("123456", "req-1", "9988")).not.toBe(eventoIdDe("123456", "req-2", "9988"));
  });

  it("el user_id del cuerpo forma parte del eventoId: un reenvío firmado con otro user_id no pisa el evento real (S3)", () => {
    const real = eventoIdDe("123456", "req-1", "9988");
    expect(eventoIdDe("123456", "req-1", "1111")).not.toBe(real);
    expect(eventoIdDe("123456", "req-1", null)).not.toBe(real);
    expect(eventoIdDe("123456", "req-1", null)).toMatch(/^[0-9a-f]{64}$/);
    expect(eventoIdDe("123456", "req-1", null)).toBe(eventoIdDe("123456", "req-1", null));
  });

  it("la misma firma con otro user_id registra otro evento (el real sigue intacto)", async () => {
    const t = await armar();

    expect((await post(t.base)).status).toBe(200);
    const forjado = await post(t.base, {
      body: { type: "payment", data: { id: "123456" }, user_id: "1111" },
    });

    expect(forjado.status).toBe(200);
    expect(t.registrados).toEqual([
      eventoIdDe("123456", "req-1", "9988"),
      eventoIdDe("123456", "req-1", "1111"),
    ]);
  });

  it("la reentrega de un evento fallido se encola con el intento que devuelve el registro", async () => {
    const t = await armar({
      registrar: async () => ({ nuevo: false, procesado: false, intento: 2 }),
    });

    expect((await post(t.base)).status).toBe(200);

    expect(t.encolados).toMatchObject([
      { eventoId: eventoIdDe("123456", "req-1", "9988"), intento: 2 },
    ]);
  });

  it("entrega repetida sin procesar: 200 y se encola con el mismo eventoId (la cola lo colapsa)", async () => {
    const t = await armar();

    expect((await post(t.base)).status).toBe(200);
    expect((await post(t.base)).status).toBe(200);

    expect(t.encolados.map((e) => e.eventoId)).toEqual([
      eventoIdDe("123456", "req-1", "9988"),
      eventoIdDe("123456", "req-1", "9988"),
    ]);
  });

  it("entrega repetida de un evento ya procesado: 200 sin volver a encolar", async () => {
    const t = await armar({ registrar: async () => ({ nuevo: false, procesado: true }) });

    const res = await post(t.base);

    expect(res.status).toBe(200);
    expect(t.encolados).toEqual([]);
  });

  it("lee el data.id del query cuando viene (la firma lo cubre) y acepta data.id numérico en el cuerpo", async () => {
    const t = await armar();

    const res = await post(t.base, { body: { type: "payment", data: { id: 123456 } } });

    expect(res.status).toBe(200);
    expect(t.encolados[0]).toMatchObject({ paymentId: "123456", userId: null });
  });

  it("acepta el formato IPN (topic) y toma el id del cuerpo si no está en el query", async () => {
    const t = await armar();

    const res = await post(t.base, {
      query: "?topic=payment",
      body: { data: { id: "123456" } },
    });

    expect(res.status).toBe(200);
    expect(t.encolados).toHaveLength(1);
  });

  it("un tipo que no es payment se confirma (200) sin encolar", async () => {
    const t = await armar();

    const res = await post(t.base, { query: "?data.id=123456&type=merchant_order" });

    expect(res.status).toBe(200);
    expect(t.registrados).toEqual([]);
    expect(t.encolados).toEqual([]);
  });

  it.each([
    ["sin x-signature", { firma: null }],
    ["sin x-request-id", { requestId: null }],
    ["firma de otro secreto", { firma: firmar("123456", "req-1", AHORA / 1000, "otro") }],
    ["firma de otro data.id", { firma: firmar("999", "req-1", AHORA / 1000) }],
    ["firma con timestamp vencido", { firma: firmar("123456", "req-1", AHORA / 1000 - 3600) }],
    ["firma malformada", { firma: "basura" }],
  ])("401 sin detalles y sin efectos: %s", async (_nombre, extra) => {
    const t = await armar();

    const res = await post(t.base, extra);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ status: "unauthorized" });
    expect(t.registrados).toEqual([]);
    expect(t.encolados).toEqual([]);
  });

  it("falla cerrado: sin secreto configurado responde 503 aunque la firma parezca válida", async () => {
    const t = await armar({ secreto: undefined });

    const res = await post(t.base);

    expect(res.status).toBe(503);
    expect(t.registrados).toEqual([]);
    expect(t.encolados).toEqual([]);
  });

  it("400 si el cuerpo no es JSON", async () => {
    const t = await armar();

    const res = await post(t.base, { raw: "{no es json" });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ status: "bad_request" });
    expect(t.encolados).toEqual([]);
  });

  it.each([
    ["sin data.id en ningún lado", { query: "?type=payment", body: { type: "payment" } }],
    ["data.id con caracteres raros", { query: "?data.id=../x&type=payment", body: {} }],
    ["cuerpo que no es un objeto", { body: [1, 2] }],
    ["sin tipo", { query: "?data.id=123456", body: { data: { id: "123456" } } }],
  ])("400 por forma inválida: %s", async (_nombre, extra) => {
    const t = await armar();

    const res = await post(t.base, extra);

    expect(res.status).toBe(400);
    expect(t.registrados).toEqual([]);
  });

  it("413 si el cuerpo supera el tope (por content-length)", async () => {
    const t = await armar({ maxBytes: 64 });

    const res = await post(t.base, { raw: JSON.stringify({ relleno: "x".repeat(500) }) });

    expect(res.status).toBe(413);
    expect(t.encolados).toEqual([]);
  });

  it("413 si el cuerpo supera el tope aunque llegue por chunks (sin content-length)", async () => {
    const t = await armar({ maxBytes: 64 });
    const cuerpo = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`{"relleno":"${"x".repeat(200)}`));
        c.enqueue(new TextEncoder().encode(`${"y".repeat(200)}"}`));
        c.close();
      },
    });

    const res = await fetch(`${t.base}${WEBHOOK_PATH}?data.id=123456&type=payment`, {
      method: "POST",
      headers: { "x-signature": firmar("123456", "req-1", AHORA / 1000), "x-request-id": "req-1" },
      body: cuerpo,
      duplex: "half",
    } as RequestInit);

    expect(res.status).toBe(413);
    expect(t.encolados).toEqual([]);
  });

  it("500 (para que MP reintente) si no se pudo registrar o encolar, sin filtrar el error", async () => {
    const a = await armar({
      registrar: async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
      },
    });
    const r1 = await post(a.base);
    expect(r1.status).toBe(500);
    expect(await r1.text()).not.toContain("ECONNREFUSED");
    await cerrar?.();

    const b = await armar({
      encolar: async () => {
        throw new Error("redis caído");
      },
    });
    const r2 = await post(b.base);
    expect(r2.status).toBe(500);
    expect(await r2.text()).not.toContain("redis");
  });

  it("GET a la ruta del webhook y POST a /health siguen siendo 404; /health sigue sin autenticación", async () => {
    const t = await armar();

    expect((await fetch(`${t.base}${WEBHOOK_PATH}`)).status).toBe(404);
    expect((await fetch(`${t.base}/health`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${t.base}/health`)).status).toBe(200);
  });
});
