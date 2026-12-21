import type { Cambio } from "@turnia/core";
import { describe, expect, it } from "vitest";
import { agruparCambios, formatearValor } from "./agrupar";
import { mensajeErrorConfig } from "./errores";
import {
  MAX_BYTES_PROPUESTA,
  MAX_CARACTERES,
  MAX_MENSAJES,
  validarConversacion,
  validarPropuestaTamano,
} from "./limites";
import { puedeAplicar } from "./permisos";

const cambio = (tipo: Cambio["tipo"], texto: string, extra: Partial<Cambio> = {}): Cambio => ({
  grupo: "servicios",
  tipo,
  entidad: "servicio",
  clave: texto,
  texto,
  ...extra,
});

describe("mensajeErrorConfig", () => {
  it("version_desactualizada", () => {
    expect(mensajeErrorConfig({ codigo: "version_desactualizada" })).toEqual({
      mensaje:
        "La configuración cambió mientras charlabas; pedile al asistente que vuelva a proponer",
      detalles: [],
    });
  });
  it("propuesta_invalida lista los mensajes", () => {
    const r = mensajeErrorConfig({ codigo: "propuesta_invalida", mensajes: ["a: mal", "b: peor"] });
    expect(r.mensaje).toMatch(/propuesta no es válida/i);
    expect(r.detalles).toEqual(["a: mal", "b: peor"]);
  });
  it("solo_owner y sin_acceso", () => {
    expect(mensajeErrorConfig({ codigo: "solo_owner" }).mensaje).toMatch(/solo el dueño/i);
    expect(mensajeErrorConfig({ codigo: "sin_acceso" }).mensaje).toMatch(/no tenés acceso/i);
  });
  it("error_base y códigos desconocidos dan un mensaje genérico sin filtrar nada", () => {
    for (const codigo of ["error_base", "otro", undefined]) {
      const r = mensajeErrorConfig({ codigo, mensajes: ["SELECT secreto"] });
      expect(r.mensaje).toBe("No pudimos aplicar los cambios. Probá de nuevo en un rato.");
      expect(r.detalles).toEqual([]);
    }
  });
});

describe("agruparCambios", () => {
  it("agrupa por tipo conservando el orden", () => {
    const g = agruparCambios([
      cambio("modificado", "m1"),
      cambio("agregado", "a1"),
      cambio("eliminado", "e1"),
      cambio("agregado", "a2"),
    ]);
    expect(g.agregados.map((c) => c.texto)).toEqual(["a1", "a2"]);
    expect(g.modificados.map((c) => c.texto)).toEqual(["m1"]);
    expect(g.eliminados.map((c) => c.texto)).toEqual(["e1"]);
  });
  it("sin cambios devuelve grupos vacíos", () => {
    expect(agruparCambios([])).toEqual({ agregados: [], modificados: [], eliminados: [] });
  });
});

describe("formatearValor", () => {
  it("formatea primitivos, vacíos y objetos", () => {
    expect(formatearValor(7000)).toBe("7000");
    expect(formatearValor("Corte")).toBe("Corte");
    expect(formatearValor(true)).toBe("sí");
    expect(formatearValor(false)).toBe("no");
    expect(formatearValor(undefined)).toBe("—");
    expect(formatearValor(null)).toBe("—");
    expect(formatearValor({ a: 1 })).toBe('{"a":1}');
  });
  it("trunca valores larguísimos", () => {
    expect(formatearValor("x".repeat(500)).length).toBeLessThanOrEqual(201);
  });
});

describe("límites", () => {
  it("coinciden con los del asistente", () => {
    expect(MAX_MENSAJES).toBe(60);
    expect(MAX_CARACTERES).toBe(4000);
  });
  const u = (texto: string) => ({ rol: "usuario" as const, texto });
  const a = (texto: string) => ({ rol: "asistente" as const, texto });
  it("acepta una conversación válida", () => {
    expect(validarConversacion([u("hola"), a("hola!"), u("chau")])).toBeNull();
  });
  it("rechaza vacía, más de 60, mensajes largos, último no usuario, forma inválida", () => {
    expect(validarConversacion([])).toMatch(/vacía/);
    expect(
      validarConversacion(Array.from({ length: 61 }, (_, i) => (i % 2 ? a("x") : u("x")))),
    ).toMatch(/60/);
    expect(validarConversacion([u("x".repeat(4001))])).toMatch(/4000/);
    expect(validarConversacion([u("x".repeat(4000))])).toBeNull();
    expect(validarConversacion([u("hola"), a("ey")])).toMatch(/último mensaje/);
    expect(validarConversacion([u("   ")])).toMatch(/vacío/);
    expect(validarConversacion("hola")).toMatch(/inválida/);
    expect(validarConversacion([{ rol: "sistema", texto: "x" }])).toMatch(/inválida/);
    expect(validarConversacion([{ rol: "usuario", texto: "x", extra: 1 }])).toMatch(/inválida/);
  });
  it("limita el tamaño de la propuesta", () => {
    expect(validarPropuestaTamano({ zonaHoraria: "America/Argentina/Buenos_Aires" })).toBeNull();
    expect(validarPropuestaTamano({ x: "a".repeat(MAX_BYTES_PROPUESTA) })).toMatch(
      /demasiado grande/,
    );
    const circular: Record<string, unknown> = {};
    circular.yo = circular;
    expect(validarPropuestaTamano(circular)).toMatch(/inválida/);
  });
});

describe("puedeAplicar", () => {
  it("solo el dueño", () => {
    expect(puedeAplicar("owner")).toBe(true);
    expect(puedeAplicar("staff")).toBe(false);
    expect(puedeAplicar(undefined)).toBe(false);
    expect(puedeAplicar("OWNER")).toBe(false);
  });
});
