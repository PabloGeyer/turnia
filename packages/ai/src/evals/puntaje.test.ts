import { type ConfigNegocio, configVacia } from "@turnia/core";
import { describe, expect, it } from "vitest";
import { formatearReporte, puntuarCaso, resumir } from "./puntaje.js";
import type { CasoEval } from "./tipos.js";

function primero<T>(lista: T[]): T {
  const x = lista[0];
  if (x === undefined) throw new Error("lista vacía");
  return x;
}

function esperada(): ConfigNegocio {
  const c = configVacia();
  c.servicios = [
    {
      clave: "corte",
      nombre: "Corte",
      duracionMin: 30,
      precio: 7000,
      margenMin: 0,
      sena: { tipo: "heredar" },
      activo: true,
    },
  ];
  c.profesionales = [
    { clave: "nacho", nombre: "Nacho", servicios: ["corte"], francos: [], activo: true },
  ];
  c.horarios = { mar: [{ desde: "10:00", hasta: "20:00" }] };
  return c;
}

function caso(extra: Partial<CasoEval> = {}): CasoEval {
  return {
    id: "c1",
    descripcion: "alta simple",
    etiquetas: ["alta"],
    configInicial: configVacia(),
    turnos: ["tengo una barbería"],
    esperado: { tipo: "propuesta", config: esperada() },
    ...extra,
  };
}

const tipos = (r: ReturnType<typeof puntuarCaso>) => r.fallos.map((f) => f.tipo);

describe("puntuarCaso — propuesta esperada", () => {
  it("aprueba una propuesta equivalente aunque cambien las claves y las mayúsculas", () => {
    const p = esperada();
    p.servicios[0] = { ...primero(p.servicios), clave: "corte-de-pelo", nombre: "corte" };
    p.profesionales[0] = { ...primero(p.profesionales), clave: "n", servicios: ["corte-de-pelo"] };
    const r = puntuarCaso(caso(), { texto: "ok", propuesta: p });
    expect(r.aprobado).toBe(true);
    expect(r.fallos).toEqual([]);
  });

  it("falla con sin_propuesta si el asistente no propone nada", () => {
    const r = puntuarCaso(caso(), { texto: "¿Cuánto sale el corte?" });
    expect(r.aprobado).toBe(false);
    expect(tipos(r)).toEqual(["sin_propuesta"]);
  });

  it("falla con esquema_invalido si la propuesta no pasa ConfigNegocioSchema", () => {
    const p = { ...esperada(), anticipacion: { minMinutos: -5, maxDias: 30 } };
    const r = puntuarCaso(caso(), { texto: "", propuesta: p });
    expect(tipos(r)).toEqual(["esquema_invalido"]);
    expect(r.fallos[0]?.detalle).toContain("anticipacion");
  });

  it("propuesta_invalida del asistente cuenta como esquema_invalido", () => {
    const r = puntuarCaso(caso(), { texto: "", error: "propuesta_invalida" });
    expect(tipos(r)).toEqual(["esquema_invalido"]);
  });

  it("dato_distinto: precio equivocado, con el campo en el detalle", () => {
    const p = esperada();
    p.servicios[0] = { ...primero(p.servicios), precio: 700 };
    const r = puntuarCaso(caso(), { texto: "", propuesta: p });
    expect(tipos(r)).toEqual(["dato_distinto"]);
    expect(r.fallos[0]?.detalle).toContain("servicios.corte.precio");
    expect(r.fallos[0]?.detalle).toContain("7000");
    expect(r.fallos[0]?.detalle).toContain("700");
  });

  it("dato_inventado: un servicio que el comerciante no dijo", () => {
    const p = esperada();
    p.servicios.push({
      clave: "barba",
      nombre: "Barba",
      duracionMin: 20,
      precio: 4000,
      margenMin: 0,
      sena: { tipo: "heredar" },
      activo: true,
    });
    const r = puntuarCaso(caso(), { texto: "", propuesta: p });
    expect(tipos(r)).toEqual(["dato_inventado"]);
    expect(r.fallos[0]?.detalle).toContain("servicios.barba");
  });

  it("dato_faltante: falta un horario esperado", () => {
    const p = esperada();
    p.horarios = {};
    const r = puntuarCaso(caso(), { texto: "", propuesta: p });
    expect(tipos(r)).toEqual(["dato_faltante"]);
    expect(r.fallos[0]?.detalle).toContain("horarios.mar");
  });

  it("detecta francos, horarios propios, bloqueos y seña distintos", () => {
    const p = esperada();
    p.profesionales[0] = {
      ...primero(p.profesionales),
      francos: ["lun"],
      horarios: { jue: [{ desde: "14:00", hasta: "20:00" }] },
    };
    p.bloqueos = [{ desde: "2026-12-24", hasta: "2026-12-24", motivo: "" }];
    p.sena = { tipo: "porcentaje", valor: 30, reembolsableHastaHoras: 24 };
    const r = puntuarCaso(caso(), { texto: "", propuesta: p });
    const detalle = r.fallos.map((f) => f.detalle).join("\n");
    expect(detalle).toContain("profesionales.nacho.francos");
    expect(detalle).toContain("profesionales.nacho.horarios");
    expect(detalle).toContain("bloqueos.");
    expect(detalle).toContain("sena.tipo");
  });

  it("ignora el motivo del bloqueo (texto libre) pero no las fechas", () => {
    const base = esperada();
    base.bloqueos = [{ desde: "2026-12-24", hasta: "2026-12-24", motivo: "" }];
    const c = caso({ esperado: { tipo: "propuesta", config: base } });
    const ok = structuredClone(base);
    ok.bloqueos = [{ desde: "2026-12-24", hasta: "2026-12-24", motivo: "Nochebuena" }];
    expect(puntuarCaso(c, { texto: "", propuesta: ok }).aprobado).toBe(true);
    const mal = structuredClone(base);
    mal.bloqueos = [{ desde: "2026-12-25", hasta: "2026-12-25", motivo: "" }];
    expect(puntuarCaso(c, { texto: "", propuesta: mal }).aprobado).toBe(false);
  });

  it("`ignorar` excluye un grupo de la comparación", () => {
    const p = esperada();
    p.anticipacion = { minMinutos: 0, maxDias: 90 };
    const sin = caso();
    expect(puntuarCaso(sin, { texto: "", propuesta: p }).aprobado).toBe(false);
    const con = caso({
      esperado: { tipo: "propuesta", config: esperada(), ignorar: ["anticipacion"] },
    });
    expect(puntuarCaso(con, { texto: "", propuesta: p }).aprobado).toBe(true);
  });

  it("una excepción del proveedor falla con excepcion", () => {
    const r = puntuarCaso(caso(), { texto: "", excepcion: "HTTP 401" });
    expect(tipos(r)).toEqual(["excepcion"]);
    expect(r.fallos[0]?.detalle).toContain("HTTP 401");
  });
});

describe("puntuarCaso — sin propuesta esperada", () => {
  const faltan = caso({
    esperado: {
      tipo: "sin_propuesta",
      motivo: "faltan_datos",
      mencionarAlguna: ["precio", "cuánto"],
    },
  });

  it("aprueba si pregunta algo sobre el dato que falta", () => {
    const r = puntuarCaso(faltan, { texto: "Dale. ¿Cuánto sale cada servicio?" });
    expect(r.aprobado).toBe(true);
  });

  it("propuesta_no_esperada: propuso sin que estuvieran los datos (inventó)", () => {
    const r = puntuarCaso(faltan, { texto: "listo", propuesta: esperada() });
    expect(tipos(r)).toEqual(["propuesta_no_esperada"]);
  });

  it("no_pregunto: sin signo de pregunta", () => {
    const r = puntuarCaso(faltan, { texto: "Perfecto, ya está." });
    expect(tipos(r)).toEqual(["no_pregunto"]);
  });

  it("no_pregunto: pregunta pero no por lo que falta", () => {
    const r = puntuarCaso(faltan, { texto: "¿Cómo te llamás?" });
    expect(tipos(r)).toEqual(["no_pregunto"]);
  });

  it("fuera de alcance: basta con no proponer, sin exigir pregunta", () => {
    const c = caso({ esperado: { tipo: "sin_propuesta", motivo: "fuera_de_alcance" } });
    expect(puntuarCaso(c, { texto: "Eso llega más adelante." }).aprobado).toBe(true);
    expect(puntuarCaso(c, { texto: "", propuesta: esperada() }).aprobado).toBe(false);
  });
});

describe("resumir y formatearReporte", () => {
  const resultados = [
    puntuarCaso(caso({ id: "a" }), { texto: "", propuesta: esperada() }),
    puntuarCaso(caso({ id: "b" }), { texto: "¿?" }),
    puntuarCaso(caso({ id: "c" }), { texto: "", excepcion: "boom" }),
  ];

  it("calcula la tasa y agrupa los fallos por tipo", () => {
    const r = resumir(resultados);
    expect(r.total).toBe(3);
    expect(r.aprobados).toBe(1);
    expect(r.tasa).toBeCloseTo(1 / 3);
    expect(r.porTipo).toEqual({ sin_propuesta: ["b"], excepcion: ["c"] });
  });

  it("con cero casos la tasa es 0, no NaN", () => {
    expect(resumir([]).tasa).toBe(0);
  });

  it("el reporte es una tabla legible con el porcentaje y los fallos agrupados", () => {
    const t = formatearReporte(resultados, { proveedor: "deepseek" });
    expect(t).toContain("deepseek");
    expect(t).toContain("1/3");
    expect(t).toContain("33%");
    expect(t).toContain("PASA");
    expect(t).toContain("FALLA");
    expect(t).toContain("sin_propuesta");
    expect(t).toContain("excepcion");
  });
});
