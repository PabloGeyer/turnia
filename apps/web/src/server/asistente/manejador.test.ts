import { crearProveedorFalso } from "@turnia/ai";
import { configVacia } from "@turnia/core";
import { describe, expect, it, vi } from "vitest";
import { MAX_BYTES_CONVERSACION } from "../../lib/asistente/limites";
import type { ContextoAsistente } from "./contexto";
import { type DepsTurno, manejarTurno } from "./manejador";
import { crearLimitadorMemoria } from "./rate-limit";

const ORIGEN = "https://turnia.app";
const ctx = (id: string): ContextoAsistente => ({ usuarioId: id, negocioId: "n", rol: "owner" });

function deps(extra: Partial<DepsTurno> = {}) {
  const leerConfig = vi.fn(async () => ({ config: configVacia(), version: "v1" }));
  const d: DepsTurno = {
    origenes: [ORIGEN],
    contexto: async () => ctx("u1"),
    limitador: crearLimitadorMemoria({ max: 10, ventanaMs: 60_000, ahora: () => 0 }),
    leerConfig,
    llm: () => crearProveedorFalso(["Hola, ¿qué servicios ofrecés?"]),
    ...extra,
  };
  return { d, leerConfig };
}

function post(cuerpo: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://turnia.app/api/asistente", {
    method: "POST",
    headers: { origin: ORIGEN, "content-type": "application/json", ...headers },
    body: typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo),
  });
}
const valido = { mensajes: [{ rol: "usuario", texto: "hola" }] };

describe("manejarTurno", () => {
  it("responde el stream NDJSON a un pedido válido", async () => {
    const { d } = deps();
    const r = await manejarTurno(post(valido), d);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/x-ndjson");
    expect(await r.text()).toContain('"t":"fin"');
  });

  it("limita a 10 turnos por minuto por usuario: el 11º es 429 en español y antes de leer la config", async () => {
    const { d, leerConfig } = deps({ llm: () => crearProveedorFalso(() => "ok") });
    for (let i = 0; i < 10; i++) expect((await manejarTurno(post(valido), d)).status).toBe(200);
    expect(leerConfig).toHaveBeenCalledTimes(10);
    const r = await manejarTurno(post(valido), d);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await r.json()).mensaje).toMatch(/demasiad|esper/i);
    expect(leerConfig).toHaveBeenCalledTimes(10);
  });

  it("otro usuario no se ve afectado y la ventana se reinicia", async () => {
    let t = 0;
    let quien = "u1";
    const { d } = deps({
      contexto: async () => ctx(quien),
      limitador: crearLimitadorMemoria({ max: 1, ventanaMs: 60_000, ahora: () => t }),
      llm: () => crearProveedorFalso(() => "ok"),
    });
    expect((await manejarTurno(post(valido), d)).status).toBe(200);
    expect((await manejarTurno(post(valido), d)).status).toBe(429);
    quien = "u2";
    expect((await manejarTurno(post(valido), d)).status).toBe(200);
    quien = "u1";
    t = 60_000;
    expect((await manejarTurno(post(valido), d)).status).toBe(200);
  });

  it("sin sesión: 401 y no consume cuota", async () => {
    const { d, leerConfig } = deps({ contexto: async () => null });
    expect((await manejarTurno(post(valido), d)).status).toBe(401);
    expect(leerConfig).not.toHaveBeenCalled();
  });

  it("origen: rechaza http vs https, otro host y X-Forwarded-Host falsificado (403)", async () => {
    const { d, leerConfig } = deps();
    for (const h of [
      { origin: "http://turnia.app" },
      { origin: "https://evil.com", host: "evil.com" },
      { origin: "https://evil.com", "x-forwarded-host": "turnia.app" },
      { origin: "" },
    ]) {
      expect((await manejarTurno(post(valido, h), d)).status).toBe(403);
    }
    expect(leerConfig).not.toHaveBeenCalled();
  });

  it("entrada inválida se rechaza antes de leer la config (400)", async () => {
    const { d, leerConfig } = deps();
    const casos: unknown[] = [
      "no es json",
      { mensajes: [] },
      { mensajes: [{ rol: "asistente", texto: "x" }] },
      { mensajes: [{ rol: "usuario", texto: "x".repeat(4001) }] },
      {
        mensajes: Array.from({ length: 61 }, (_, i) => ({
          rol: i % 2 ? "asistente" : "usuario",
          texto: "x",
        })),
      },
      { otra: 1 },
    ];
    for (const c of casos) expect((await manejarTurno(post(c), d)).status).toBe(400);
    expect(leerConfig).not.toHaveBeenCalled();
  });

  it("exige application/json (415)", async () => {
    const { d } = deps();
    const r = await manejarTurno(post("x", { "content-type": "text/plain" }), d);
    expect(r.status).toBe(415);
  });

  it("corta cuerpos enormes con 413 sin leerlos enteros", async () => {
    const { d, leerConfig } = deps();
    const r = await manejarTurno(post("x".repeat(MAX_BYTES_CONVERSACION + 10)), d);
    expect(r.status).toBe(413);
    expect(leerConfig).not.toHaveBeenCalled();
  });

  it("un fallo de la base da 500 genérico", async () => {
    const { d } = deps({
      leerConfig: async () => {
        throw new Error("password=hunter2");
      },
    });
    const r = await manejarTurno(post(valido), d);
    expect(r.status).toBe(500);
    expect(await r.text()).not.toContain("hunter2");
  });
});
