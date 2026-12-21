import { crearSTTFalso, type ProveedorSTT } from "@turnia/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_BYTES_AUDIO } from "../../lib/asistente/audio";
import { manejarAudio } from "./audio";
import type { ContextoAsistente } from "./contexto";
import { manejarTurno } from "./manejador";
import { crearLimitadorMemoria } from "./rate-limit";

const ORIGEN = "https://turnia.app";
const ctx = (id: string): ContextoAsistente => ({ usuarioId: id, negocioId: "n", rol: "owner" });

function deps(stt: ProveedorSTT, extra = {}) {
  return {
    origenes: [ORIGEN],
    contexto: async () => ctx("u1"),
    limitador: crearLimitadorMemoria({ max: 10, ventanaMs: 60_000, ahora: () => 0 }),
    stt: () => stt,
    ...extra,
  };
}

function post(cuerpo: Uint8Array | string, headers: Record<string, string> = {}): Request {
  return new Request("https://turnia.app/api/asistente/audio", {
    method: "POST",
    headers: { origin: ORIGEN, "content-type": "audio/webm;codecs=opus", ...headers },
    body: cuerpo as BodyInit,
  });
}
const audio = (n = 2000) => new Uint8Array(n).fill(7);

afterEach(() => vi.restoreAllMocks());

describe("manejarAudio", () => {
  it("transcribe con el proveedor falso y devuelve el texto (sin enviarlo como mensaje)", async () => {
    const stt = crearSTTFalso("agregá alisado, dos horas");
    const r = await manejarAudio(post(audio()), deps(stt));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ texto: "agregá alisado, dos horas" });
    expect(stt.llamadas).toEqual([{ bytes: 2000, mime: "audio/webm" }]);
  });

  it("acepta solo MIME de la lista (415 sin leer el cuerpo ni llamar al proveedor)", async () => {
    const stt = crearSTTFalso();
    for (const ct of ["text/plain", "application/json", "video/webm", "audio/x-evil", ""]) {
      const r = await manejarAudio(post(audio(), { "content-type": ct }), deps(stt));
      expect(r.status).toBe(415);
      expect((await r.json()).mensaje).toMatch(/formato/i);
    }
    expect(stt.llamadas).toHaveLength(0);
  });

  it("corta audios de más de 10 MB con 413", async () => {
    const stt = crearSTTFalso();
    const r = await manejarAudio(post(audio(MAX_BYTES_AUDIO + 1)), deps(stt));
    expect(r.status).toBe(413);
    expect(stt.llamadas).toHaveLength(0);
    const ok = await manejarAudio(post(audio(MAX_BYTES_AUDIO)), deps(stt));
    expect(ok.status).toBe(200);
  });

  it("audio vacío: 400", async () => {
    const stt = crearSTTFalso();
    const r = await manejarAudio(post(new Uint8Array(0)), deps(stt));
    expect(r.status).toBe(400);
    expect(stt.llamadas).toHaveLength(0);
  });

  it("reusa auth, origen y rate limit: 401, 403 y 429 sin tocar el proveedor", async () => {
    const stt = crearSTTFalso();
    expect(
      (await manejarAudio(post(audio()), deps(stt, { contexto: async () => null }))).status,
    ).toBe(401);
    for (const h of [
      { origin: "http://turnia.app" },
      { origin: "https://evil.com", "x-forwarded-host": "turnia.app" },
    ]) {
      expect((await manejarAudio(post(audio(), h), deps(stt))).status).toBe(403);
    }
    expect(stt.llamadas).toHaveLength(0);

    const d = deps(stt, {
      limitador: crearLimitadorMemoria({ max: 2, ventanaMs: 60_000, ahora: () => 0 }),
    });
    expect((await manejarAudio(post(audio()), d)).status).toBe(200);
    expect((await manejarAudio(post(audio()), d)).status).toBe(200);
    const r = await manejarAudio(post(audio()), d);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("comparte el cupo con los turnos de chat", async () => {
    const stt = crearSTTFalso();
    const limitador = crearLimitadorMemoria({ max: 1, ventanaMs: 60_000, ahora: () => 0 });
    expect((await manejarAudio(post(audio()), deps(stt, { limitador }))).status).toBe(200);
    const turno = await manejarTurno(
      new Request("https://turnia.app/api/asistente", {
        method: "POST",
        headers: { origin: ORIGEN, "content-type": "application/json" },
        body: JSON.stringify({ mensajes: [{ rol: "usuario", texto: "hola" }] }),
      }),
      {
        ...deps(stt, { limitador }),
        leerConfig: async () => {
          throw new Error("no debería llegar");
        },
        llm: () => {
          throw new Error("no debería llegar");
        },
      },
    );
    expect(turno.status).toBe(429);
  });

  it("errores del proveedor: mensaje en español sin detalles, y no se loguea audio ni texto", async () => {
    const espiar = [
      vi.spyOn(console, "error"),
      vi.spyOn(console, "log"),
      vi.spyOn(console, "warn"),
    ];
    const stt: ProveedorSTT = {
      nombre: "groq",
      modo: "real",
      async transcribir() {
        throw new Error("401 Bearer gsk-SECRETA en api.groq.com: contenido del audio");
      },
    };
    const r = await manejarAudio(post(audio()), deps(stt));
    expect(r.status).toBe(502);
    const texto = await r.text();
    expect(texto).toMatch(/transcribir/i);
    expect(texto).not.toMatch(/gsk|groq|Bearer/i);
    const logueado = JSON.stringify(espiar.flatMap((e) => e.mock.calls));
    expect(logueado).not.toMatch(/gsk|SECRETA|contenido del audio/);
  });

  it("no loguea la transcripción en el camino feliz", async () => {
    const espiar = [
      vi.spyOn(console, "error"),
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
    ];
    await manejarAudio(post(audio()), deps(crearSTTFalso("dato privado del cliente")));
    expect(espiar.every((e) => e.mock.calls.length === 0)).toBe(true);
  });

  it("transcripción vacía: 422 en español", async () => {
    const r = await manejarAudio(post(audio()), deps(crearSTTFalso("   ")));
    expect(r.status).toBe(422);
    expect((await r.json()).mensaje).toMatch(/no pudimos entender/i);
  });

  it("recorta la transcripción al máximo de un mensaje", async () => {
    const r = await manejarAudio(post(audio()), deps(crearSTTFalso("x".repeat(9000))));
    expect((await r.json()).texto).toHaveLength(4000);
  });
});
