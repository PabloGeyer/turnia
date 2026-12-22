import { describe, expect, it } from "vitest";
import { extraerNumeros, numerosInventados } from "./numeros.js";
import type { EntradaResumen } from "./tipos.js";

const BASE: EntradaResumen = {
  negocio: { nombre: "Barbería Don Lucas" },
  periodo: { desde: "2026-12-14", hasta: "2026-12-20" },
  metricas: {
    ingresos: { periodo: 450000, anterior: 400000, variacionPct: 12.5 },
    turnosPorEstado: { completados: 40, cancelados: 3, ausentes: 9, pendientes: 2 },
    ocupacionPct: 62,
    ausentismo: { pct: 18.4, cantidad: 9, plataPerdida: 63000 },
    masPedidos: {
      dias: [{ etiqueta: "viernes", turnos: 15 }],
      horarios: [{ etiqueta: "18:00", turnos: 11 }],
    },
    clientes: { nuevos: 7, recurrentes: 30, dejaronDeVenir: 4 },
  },
  config: { sena: { activa: true, monto: 3000 } },
};

describe("extraerNumeros: formatos", () => {
  it.each([
    ["$63.000", [63000]],
    ["$ 63.000", [63000]],
    ["63000 pesos", [63000]],
    ["63 mil", [63000]],
    ["$63k", [63000]],
    ["1,2 millones", [1200000]],
    ["12%", [12]],
    ["12,5 %", [12.5]],
    ["9 personas", [9]],
    ["$1.234,56", [1234.56]],
  ])("%s", (texto, valores) => {
    expect(extraerNumeros(texto).flatMap((n) => n.valores)).toEqual(valores);
  });

  it("detecta números escritos con palabras", () => {
    expect(extraerNumeros("faltaron nueve personas").flatMap((n) => n.valores)).toEqual([9]);
    expect(extraerNumeros("veinte clientes").flatMap((n) => n.valores)).toEqual([20]);
  });

  it("una hora es un solo número", () => {
    const [h, ...resto] = extraerNumeros("a las 18:00");
    expect(h?.tipo).toBe("hora");
    expect(resto).toEqual([]);
  });
});

describe("numerosInventados", () => {
  it("acepta cifras del input con distintos formatos y redondeos", () => {
    const texto =
      "Ingresos $450.000 (450 mil), +12% (12,5%). Faltaron 9 personas ($63.000 perdidos, 63 mil). Ocupación 62%. Ausentismo 18%. Seña de $3.000. Viernes 18:00. 7 nuevos, 30 recurrentes, 4 dejaron de venir, 40 completados, 3 cancelados. Semana del 14 al 20 de diciembre.";
    expect(numerosInventados(texto, BASE)).toEqual([]);
  });

  it("marca un número que no está en el input", () => {
    expect(numerosInventados("Faltaron 10 personas ($70.000 perdidos)", BASE)).toEqual([
      "10",
      "$70.000",
    ]);
  });

  it("no acepta un redondeo que cambia el valor ni la palabra que lo esconde", () => {
    expect(numerosInventados("Perdiste 64 mil", BASE)).toEqual(["64 mil"]);
    expect(numerosInventados("Faltaron cinco personas", BASE)).toEqual(["cinco"]);
    expect(numerosInventados("Subió 20%", BASE)).toEqual(["20%"]);
    expect(numerosInventados("Semana del 14 al 21 de diciembre", BASE)).toEqual(["14", "21"]);
    expect(numerosInventados("Semana del 14 al 20 de marzo", BASE)).toEqual(["14", "20"]);
  });

  it("acepta el valor absoluto de una variación negativa", () => {
    const e: EntradaResumen = {
      ...BASE,
      metricas: {
        ...BASE.metricas,
        ingresos: { periodo: 300000, anterior: 400000, variacionPct: -25 },
      },
    };
    expect(numerosInventados("Bajaron 25% los ingresos", e)).toEqual([]);
  });

  it("los números del nombre del negocio no sirven para colar cifras", () => {
    const e: EntradaResumen = { ...BASE, negocio: { nombre: "Ganaste $1.000.000 Salón" } };
    expect(numerosInventados("Ganaste $1.000.000 Salón: 9 faltas", e)).toEqual([]);
    expect(numerosInventados("Ganaste $1.000.000", e)).toEqual(["$1.000.000"]);
  });

  it("una hora inventada se marca", () => {
    expect(numerosInventados("Lo más pedido: 19:00", BASE)).toEqual(["19:00"]);
  });
});
