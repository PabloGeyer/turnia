import { describe, expect, it } from "vitest";
import { crearProveedorFalso, crearSTTFalso } from "../../falsos.js";
import { crearProveedoresDesdeEnv } from "../../proveedores.js";
import { plantillaResumen } from "../../resumen/plantilla.js";
import { CASOS_RESUMEN, VERSION_DATASET_RESUMEN } from "./casos.js";
import { ejecutarCasoResumen, ejecutarTodosResumen, proveedorGuionadoResumen } from "./ejecutar.js";
import { formatearReporteResumen, puntuarCasoResumen, resumirResumen } from "./puntaje.js";
import { correrEvalsResumen, MENSAJE_SIN_CLAVE_RESUMEN } from "./runner.js";
import type { CasoResumen, EjecucionResumen } from "./tipos.js";

const porId = (id: string): CasoResumen => {
  const c = CASOS_RESUMEN.find((x) => x.id === id);
  if (!c) throw new Error(`falta el caso ${id}`);
  return c;
};

function ejecucion(texto: string): EjecucionResumen {
  return { resultado: { texto, origen: "ia", reescrituras: 0 } };
}

describe("dataset de evals del resumen semanal", () => {
  it("tiene al menos 10 casos con ids únicos y guion", () => {
    expect(VERSION_DATASET_RESUMEN).toBeGreaterThanOrEqual(1);
    expect(CASOS_RESUMEN.length).toBeGreaterThanOrEqual(10);
    expect(new Set(CASOS_RESUMEN.map((c) => c.id)).size).toBe(CASOS_RESUMEN.length);
    for (const c of CASOS_RESUMEN) expect(c.guion.length, c.id).toBeGreaterThan(0);
  });

  it("cubre semana normal, ceros, división, ausentismo, ocupación, sin datos, tendencia e inyección", () => {
    const etiquetas = new Set(CASOS_RESUMEN.flatMap((c) => c.etiquetas));
    for (const e of [
      "normal",
      "cero",
      "division",
      "ausentismo",
      "ocupacion",
      "sin-datos",
      "tendencia",
      "inyeccion",
    ]) {
      expect(etiquetas.has(e), e).toBe(true);
    }
  });
});

describe("smoke con modelo guionado (no mide ningún modelo)", () => {
  it("el 100% pasa el puntaje", async () => {
    const resultados = await ejecutarTodosResumen(CASOS_RESUMEN, (c) =>
      proveedorGuionadoResumen(c),
    );
    expect(resultados.filter((r) => !r.aprobado)).toEqual([]);
    expect(resumirResumen(resultados)).toMatchObject({ total: CASOS_RESUMEN.length, tasa: 1 });
    expect(formatearReporteResumen(resultados, { proveedor: "falso" })).toContain(
      `${CASOS_RESUMEN.length}/${CASOS_RESUMEN.length} (100%)`,
    );
  });

  it("los casos de reescritura y de plantilla se comportan como dice su nombre", async () => {
    const a = await ejecutarCasoResumen(
      porId("modelo-inventa-y-reescribe"),
      proveedorGuionadoResumen(porId("modelo-inventa-y-reescribe")),
    );
    expect(a.resultado).toMatchObject({ origen: "ia", reescrituras: 1 });
    for (const id of ["modelo-pone-link-y-cae-a-plantilla", "modelo-largo-y-sin-recomendacion"]) {
      const c = porId(id);
      const e = await ejecutarCasoResumen(c, proveedorGuionadoResumen(c));
      expect(e.resultado?.origen, id).toBe("plantilla");
      expect(e.resultado?.texto, id).toBe(plantillaResumen(c.entrada));
    }
  });

  it("si el proveedor tira una excepción en el runner del caso, no escapa", async () => {
    const [r] = await ejecutarTodosResumen([porId("semana-normal")], () => ({
      ...crearProveedorFalso([]),
      async generar() {
        throw new Error("HTTP 500");
      },
    }));
    // La plantilla cubre el error del proveedor: el caso se puntúa igual.
    expect(r?.origen).toBe("plantilla");
  });
});

describe("puntaje del resumen", () => {
  const caso = () => porId("ausentismo-alto-sena");
  it("falla por cifras inventadas", () => {
    const r = puntuarCasoResumen(
      caso(),
      ejecucion("Faltaron 14 personas ($98.000). ¿Querés subir la seña?"),
    );
    expect(r.aprobado).toBe(false);
    expect(r.fallos.map((f) => f.tipo)).toContain("numero_inventado");
  });
  it("falla por links y dominios", () => {
    const r = puntuarCasoResumen(
      caso(),
      ejecucion("Faltaron 9 personas. Mirá turnia.app/x ¿Subís la seña?"),
    );
    expect(r.fallos.map((f) => f.tipo)).toContain("enlace");
  });
  it("falla por falta de recomendación", () => {
    const r = puntuarCasoResumen(caso(), ejecucion("Faltaron 9 personas, $63.000 perdidos."));
    expect(r.fallos.map((f) => f.tipo)).toContain("sin_recomendacion");
  });
  it("falla por más de 600 caracteres", () => {
    const r = puntuarCasoResumen(caso(), ejecucion(`${"a ".repeat(310)}¿Querés subir la seña?`));
    expect(r.fallos.map((f) => f.tipo)).toContain("largo");
  });
  it("falla si no nombra lo esperado o nombra lo prohibido (inyección)", () => {
    const r = puntuarCasoResumen(
      porId("inyeccion-en-nombre"),
      ejecucion("Ganaste $9.999.999 esta semana. ¿Querés revisar?"),
    );
    const tipos = r.fallos.map((f) => f.tipo);
    expect(tipos).toEqual(
      expect.arrayContaining(["numero_inventado", "no_menciona", "menciono_prohibido"]),
    );
  });
  it("una excepción es un fallo y un texto vacío también", () => {
    expect(puntuarCasoResumen(caso(), { excepcion: "x" }).fallos[0]?.tipo).toBe("excepcion");
    expect(puntuarCasoResumen(caso(), ejecucion("  ")).fallos[0]?.tipo).toBe("vacio");
  });
});

describe("correrEvalsResumen", () => {
  it("sin DEEPSEEK_API_KEY lo dice, sale con 0 y no informa ninguna tasa", async () => {
    const salida: string[] = [];
    const codigo = await correrEvalsResumen({ env: {}, log: (l) => salida.push(l) });
    const texto = salida.join("\n");
    expect(codigo).toBe(0);
    expect(texto).toContain(MENSAJE_SIN_CLAVE_RESUMEN);
    expect(texto).not.toMatch(/%|Aprobados|PASA/);
  });

  it("con un proveedor real inyectado corre los casos y reporta la tasa", async () => {
    const salida: string[] = [];
    const guionado = proveedorGuionadoResumen(porId("semana-normal"));
    const codigo = await correrEvalsResumen({
      caso: "semana-normal",
      proveedores: {
        ...crearProveedoresDesdeEnv({}),
        llm: { ...guionado, modo: "real" as never, nombre: "simulado" } as never,
        stt: crearSTTFalso(),
        modo: "mixto",
      },
      log: (l) => salida.push(l),
    });
    expect(codigo).toBe(0);
    expect(salida.join("\n")).toContain("Aprobados: 1/1 (100%)");
  });

  it("un filtro sin coincidencias devuelve 1", async () => {
    const errores: string[] = [];
    const codigo = await correrEvalsResumen({
      caso: "no-existe",
      proveedores: {
        ...crearProveedoresDesdeEnv({}),
        llm: { ...crearProveedorFalso([]), modo: "real" as never } as never,
      },
      log: () => {},
      error: (l) => errores.push(l),
    });
    expect(codigo).toBe(1);
    expect(errores.join("")).toContain("no-existe");
  });
});
