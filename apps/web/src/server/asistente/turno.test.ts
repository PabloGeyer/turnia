import {
  crearProveedorFalso,
  MAX_CARACTERES_MENSAJE,
  MAX_MENSAJES as MAX_MSG_AI,
} from "@turnia/ai";
import { configVacia } from "@turnia/core";
import { describe, expect, it } from "vitest";
import {
  type EventoAsistente,
  MENSAJE_ASISTENTE_NO_DISPONIBLE,
  parsearEvento,
} from "../../lib/asistente/eventos";
import { MAX_CARACTERES, MAX_MENSAJES } from "../../lib/asistente/limites";
import { origenPermitido, transmitirTurno } from "./turno";

async function leer(stream: ReadableStream<Uint8Array>): Promise<EventoAsistente[]> {
  const texto = await new Response(stream).text();
  return texto
    .split("\n")
    .filter(Boolean)
    .map((l) => parsearEvento(l))
    .filter((e): e is EventoAsistente => e !== null);
}

const mensajes = [{ rol: "usuario" as const, texto: "agregá alisado, 2 h, $35.000" }];
const propuesta = {
  ...configVacia(),
  servicios: [
    {
      clave: "alisado",
      nombre: "Alisado",
      duracionMin: 120,
      precio: 35000,
      margenMin: 0,
      sena: { tipo: "heredar" as const },
      activo: true,
    },
  ],
};

describe("límites del cliente = límites del asistente", () => {
  it("coinciden", () => {
    expect(MAX_MENSAJES).toBe(MAX_MSG_AI);
    expect(MAX_CARACTERES).toBe(MAX_CARACTERES_MENSAJE);
  });
});

describe("transmitirTurno (proveedor falso)", () => {
  it("transmite el texto y cierra con la propuesta, el diff y la versión", async () => {
    const llm = crearProveedorFalso([
      {
        texto: "Dale, agrego el alisado.",
        llamadas: [{ nombre: "proponerCambios", args: { propuesta, resumen: "Agrega alisado" } }],
      },
    ]);
    const ev = await leer(transmitirTurno({ llm, mensajes, config: configVacia(), version: "v1" }));
    const textos = ev.filter((e) => e.t === "texto").map((e) => (e as { d: string }).d);
    expect(textos.join("")).toBe("Dale, agrego el alisado.");
    const fin = ev.at(-1) as EventoAsistente;
    expect(fin.t).toBe("fin");
    if (fin.t === "fin") {
      expect(fin.version).toBe("v1");
      expect(fin.propuesta).toEqual(propuesta);
      expect(fin.resumen).toBe("Agrega alisado");
      expect(fin.cambios.some((c) => c.tipo === "agregado")).toBe(true);
    }
  });

  it("sin propuesta cierra solo con el texto", async () => {
    const llm = crearProveedorFalso(["¿Qué días trabajan?"]);
    const ev = await leer(transmitirTurno({ llm, mensajes, config: configVacia(), version: "v1" }));
    const fin = ev.at(-1) as EventoAsistente;
    expect(fin).toMatchObject({ t: "fin", texto: "¿Qué días trabajan?", cambios: [] });
    expect("propuesta" in fin).toBe(false);
  });

  it("un fallo del proveedor llega como error genérico, sin filtrar claves ni detalles", async () => {
    const llm = crearProveedorFalso(() => {
      throw new Error("401 Bearer sk-SECRETA-123 de api.deepseek.com");
    });
    const ev = await leer(transmitirTurno({ llm, mensajes, config: configVacia(), version: "v1" }));
    expect(ev).toEqual([{ t: "error", mensaje: MENSAJE_ASISTENTE_NO_DISPONIBLE }]);
  });

  it("una conversación inválida llega como error sin llamar al modelo", async () => {
    const llm = crearProveedorFalso(["no debería llamarse"]);
    const ev = await leer(
      transmitirTurno({
        llm,
        mensajes: [{ rol: "asistente", texto: "hola" }],
        config: configVacia(),
        version: "v1",
      }),
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]?.t).toBe("error");
    expect(llm.solicitudes).toHaveLength(0);
  });

  it("propuesta inválida tras reparaciones: informa error y no propone", async () => {
    const llm = crearProveedorFalso(() => ({
      texto: "",
      llamadas: [{ nombre: "proponerCambios", args: { propuesta: { malo: true }, resumen: "x" } }],
    }));
    const ev = await leer(transmitirTurno({ llm, mensajes, config: configVacia(), version: "v1" }));
    const fin = ev.at(-1) as EventoAsistente;
    expect(fin.t).toBe("fin");
    if (fin.t === "fin") {
      expect(fin.propuesta).toBeUndefined();
      expect(fin.cambios).toEqual([]);
    }
  });
});

describe("origenPermitido", () => {
  it("acepta el mismo origen y rechaza otros o ausentes", () => {
    expect(origenPermitido({ origin: "http://localhost:3000", host: "localhost:3000" })).toBe(true);
    expect(
      origenPermitido({ origin: "https://turnia.app", host: "x", forwardedHost: "turnia.app" }),
    ).toBe(true);
    expect(origenPermitido({ origin: "https://evil.com", host: "turnia.app" })).toBe(false);
    expect(origenPermitido({ origin: null, host: "turnia.app" })).toBe(false);
    expect(origenPermitido({ origin: "no es url", host: "turnia.app" })).toBe(false);
    expect(origenPermitido({ origin: "https://turnia.app.evil.com", host: "turnia.app" })).toBe(
      false,
    );
  });
});
