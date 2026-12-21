import { ConfigNegocioSchema } from "@turnia/core";
import { describe, expect, it } from "vitest";
import { CASOS, VERSION_DATASET } from "./casos.js";
import { ejecutarCaso, ejecutarTodos } from "./ejecutar.js";
import { proveedorEsperado } from "./falso-esperado.js";
import { formatearReporte, puntuarCaso, resumir } from "./puntaje.js";

describe("dataset de evals", () => {
  it("tiene ~20 conversaciones con ids únicos", () => {
    expect(VERSION_DATASET).toBeGreaterThanOrEqual(1);
    expect(CASOS.length).toBeGreaterThanOrEqual(20);
    expect(new Set(CASOS.map((c) => c.id)).size).toBe(CASOS.length);
  });

  it("toda config inicial y esperada cumple ConfigNegocioSchema", () => {
    for (const c of CASOS) {
      const inicial = ConfigNegocioSchema.safeParse(c.configInicial);
      expect(inicial.success, `${c.id}: configInicial`).toBe(true);
      if (c.esperado.tipo === "propuesta") {
        const esperada = ConfigNegocioSchema.safeParse(c.esperado.config);
        expect(esperada.success, `${c.id}: esperado`).toBe(true);
        expect(c.esperado.config, `${c.id}: la esperada no cambia nada`).not.toEqual(
          c.configInicial,
        );
      }
    }
  });

  it("cada caso tiene turnos del comerciante y fecha válida", () => {
    for (const c of CASOS) {
      expect(c.turnos.length, c.id).toBeGreaterThan(0);
      expect(c.turnos.every((t) => t.trim().length > 0)).toBe(true);
      if (c.ahora) expect(Number.isNaN(Date.parse(c.ahora)), `${c.id}: ahora`).toBe(false);
    }
  });

  it("cubre alta, edición, bloqueos, faltan datos y fuera de alcance", () => {
    const etiquetas = new Set(CASOS.flatMap((c) => c.etiquetas));
    for (const e of ["alta", "edicion", "bloqueo", "faltan-datos", "fuera-de-alcance", "sena"]) {
      expect(etiquetas.has(e), e).toBe(true);
    }
    expect(CASOS.some((c) => c.turnos.length > 1)).toBe(true);
  });
});

describe("smoke con proveedor falso que devuelve lo esperado", () => {
  it("el 100% pasa el puntaje", async () => {
    const resultados = await ejecutarTodos(CASOS, (c) => proveedorEsperado(c));
    const fallidos = resultados.filter((r) => !r.aprobado);
    expect(fallidos, JSON.stringify(fallidos)).toEqual([]);
    expect(resumir(resultados)).toMatchObject({
      total: CASOS.length,
      aprobados: CASOS.length,
      tasa: 1,
    });
    expect(formatearReporte(resultados, { proveedor: "falso" })).toContain(
      `${CASOS.length}/${CASOS.length} (100%)`,
    );
  });

  it("el asistente recibe todos los turnos del comerciante y la fecha del caso", async () => {
    const multi = CASOS.find((c) => c.turnos.length > 1);
    if (!multi) throw new Error("falta un caso multi-turno");
    const llm = proveedorEsperado(multi);
    await ejecutarCaso(multi, llm);
    const ultima = llm.solicitudes.at(-1);
    const usuarios = ultima?.mensajes.filter((m) => m.rol === "usuario") ?? [];
    // 1 mensaje de datos del sistema + los turnos del comerciante
    expect(usuarios).toHaveLength(1 + multi.turnos.length);
  });

  it("una respuesta equivocada falla con la razón correcta", async () => {
    const caso = CASOS.find((c) => c.esperado.tipo === "propuesta" && c.turnos.length === 1);
    if (caso?.esperado.tipo !== "propuesta") throw new Error("falta un caso de propuesta");
    // El modelo "se olvida" de lo pedido y devuelve la config inicial con otro precio inventado.
    const mala = structuredClone(caso.esperado.config);
    const s = mala.servicios[0];
    if (!s) throw new Error("el caso no tiene servicios");
    s.precio += 1;
    const llm = proveedorEsperado({ ...caso, esperado: { ...caso.esperado, config: mala } });
    const r = puntuarCaso(caso, await ejecutarCaso(caso, llm));
    expect(r.aprobado).toBe(false);
    expect(r.fallos.map((f) => f.tipo)).toContain("dato_distinto");
  });

  it("un modelo que pregunta cuando debía proponer falla con sin_propuesta", async () => {
    const caso = CASOS.find((c) => c.esperado.tipo === "propuesta");
    if (!caso) throw new Error("falta un caso de propuesta");
    const llm = proveedorEsperado({
      ...caso,
      esperado: { tipo: "sin_propuesta", motivo: "faltan_datos" },
    });
    const r = puntuarCaso(caso, await ejecutarCaso(caso, llm));
    expect(r.fallos.map((f) => f.tipo)).toEqual(["sin_propuesta"]);
  });

  it("un modelo que propone cuando debía preguntar falla con propuesta_no_esperada", async () => {
    const faltan = CASOS.find(
      (c) => c.esperado.tipo === "sin_propuesta" && c.esperado.motivo === "faltan_datos",
    );
    const base = CASOS.find((c) => c.esperado.tipo === "propuesta");
    if (!faltan || !base || base.esperado.tipo !== "propuesta") throw new Error("faltan casos");
    // Con la config inicial del caso "faltan datos" una propuesta ajena igual es una invención.
    const llm = proveedorEsperado({
      ...faltan,
      esperado: { tipo: "propuesta", config: base.esperado.config },
    });
    const r = puntuarCaso(faltan, await ejecutarCaso(faltan, llm));
    expect(r.fallos.map((f) => f.tipo)).toEqual(["propuesta_no_esperada"]);
  });

  it("si el proveedor tira una excepción, el caso falla con excepcion y no corta el resto", async () => {
    const primero = CASOS[0];
    if (!primero) throw new Error("sin casos");
    const resultados = await ejecutarTodos(CASOS.slice(0, 2), () => ({
      ...proveedorEsperado(primero),
      async generar() {
        throw new Error("HTTP 500");
      },
    }));
    expect(resultados.map((r) => r.fallos[0]?.tipo)).toEqual(["excepcion", "excepcion"]);
  });
});
