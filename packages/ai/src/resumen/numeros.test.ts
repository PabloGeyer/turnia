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

const conNombre = (nombre: string): EntradaResumen => ({ ...BASE, negocio: { nombre } });
const conTurnos = (completados: number, cancelados: number): EntradaResumen => ({
  ...BASE,
  metricas: {
    ...BASE.metricas,
    turnosPorEstado: { completados, cancelados, ausentes: 0, pendientes: 0 },
  },
});

describe("numerosInventados: el nombre del negocio no esconde cifras (S5)", () => {
  it("un nombre numérico o de una letra no deja pasar $64.000, «once personas» ni $99.999", () => {
    expect(numerosInventados("Perdiste $64.000", conNombre("64"), ["64"])).toEqual(["$64.000"]);
    expect(numerosInventados("Faltaron diecisiete personas", conNombre("e"), ["e"])).toEqual([
      "diecisiete",
    ]);
    expect(numerosInventados("Perdiste $99.999", conNombre("9"), ["9"])).toEqual(["$99.999"]);
    expect(numerosInventados("Perdiste $99.999", conNombre("9"))).toEqual(["$99.999"]);
    expect(numerosInventados("Perdiste $9.999", conNombre("9"))).toEqual(["$9.999"]);
    expect(numerosInventados("Son 1,64 y 64,5", conNombre("64"))).toEqual(["1,64", "64,5"]);
  });

  it("solo se exime el nombre completo, exacto y entre límites (no dentro de una palabra ni de una cifra)", () => {
    const e = conNombre("Salón 64");
    expect(numerosInventados("Resumen de Salón 64: 9 faltas.", e)).toEqual([]);
    expect(numerosInventados("Resumen de Salón 64.", e)).toEqual([]);
    expect(numerosInventados("Resumen de Salón 64, 9 faltas", e)).toEqual([]);
    // el nombre pegado a otras cifras o letras no cuenta como nombre
    expect(numerosInventados("Resumen de Salón 645", e)).toEqual(["645"]);
    expect(numerosInventados("Resumen de Salón 64.000", e)).toEqual(["64.000"]);
    // y la cifra suelta del nombre, fuera del nombre completo, se verifica
    expect(numerosInventados("Perdiste 64", e)).toEqual(["64"]);
  });

  it("quitar el nombre no une ni parte cifras: «$6» + nombre + «4.000» sigue siendo dos cifras", () => {
    const e = conNombre("Salón");
    expect(numerosInventados("$6Salón4.000", e)).not.toEqual([]);
    expect(numerosInventados("Perdiste $63 Salón .000", e)).not.toEqual([]);
  });
});

describe("extraerNumeros: números con letras compuestos y palabras sueltas", () => {
  it.each([
    ["treinta y nueve", [39]],
    ["veintiún clientes", [21]],
    ["veintiuna", [21]],
    ["ciento veinte", [120]],
    ["cuarenta y cinco mil", [45000]],
    ["dos mil quinientos", [2500]],
    ["tres millones", [3000000]],
    ["treinta y un", [31]],
    ["una persona", [1]],
    ["un turno", [1]],
    ["uno", []],
    ["la mitad", []],
    ["el doble", []],
    ["una docena", []],
    ["la mitad de los turnos", [0.5]],
    ["el doble de ingresos", [2]],
    ["media docena de clientes", [6]],
    ["una docena de turnos", [12]],
    ["un par de personas", [2]],
    ["una decena de clientes", [10]],
    ["cuarenta lucas", [40000]],
    ["cuatro palos", [4000000]],
    ["una luca", [1000]],
    ["un palo", [1000000]],
    ["treinta *y* nueve", [39]],
    ["treinta _y_ nueve", [39]],
    ["**treinta y nueve**", [39]],
    ["nueve y veinte", [9, 20]],
  ])("%s", (texto, valores) => {
    expect(extraerNumeros(texto).flatMap((n) => n.valores)).toEqual(valores);
  });

  it("un compuesto no se valida por partes: «treinta y nueve» con 30 y 9 permitidos es 39", () => {
    expect(numerosInventados("Hubo treinta y nueve turnos", BASE)).toEqual(["treinta y nueve"]);
    expect(numerosInventados("Hubo cuarenta y tres turnos", BASE)).toEqual(["cuarenta y tres"]);
    expect(numerosInventados("Hubo veintiún turnos", BASE)).toEqual(["veintiun"]);
    expect(numerosInventados("Hubo treinta y nueve turnos", conTurnos(39, 3))).toEqual([]);
    expect(numerosInventados("Hubo ciento veinte turnos", conTurnos(100, 20))).toEqual([
      "ciento veinte",
    ]);
    expect(numerosInventados("Hubo ciento veinte turnos", conTurnos(120, 3))).toEqual([]);
    expect(numerosInventados("Hubo nueve y treinta turnos", BASE)).toEqual([]);
  });

  it("uno/una/mitad/doble/docena cuentan solo con un sustantivo contable o una cantidad: el uso corriente no es una cifra", () => {
    const sinUno = conTurnos(40, 3);
    for (const texto of [
      "Una recomendación: ¿querés armar una promo?",
      "Probá una seña más alta",
      "Fue una semana buena",
      "Pasó una vez",
      "Uno de los días anduvo flojo",
      "La mitad de la semana estuvo tranquila",
      "El doble de la ocupación sería ideal",
      "Hay uno solo",
      "Una docena es mucho",
    ]) {
      expect(numerosInventados(texto, sinUno)).toEqual([]);
    }
  });

  it("las cantidades escritas con estas palabras se verifican contra la entrada", () => {
    const base = conTurnos(40, 3);
    const e: EntradaResumen = {
      ...base,
      metricas: { ...base.metricas, ingresos: { ...base.metricas.ingresos, variacionPct: 7 } },
    };
    for (const [texto, esperado] of [
      ["Faltó una persona", ["una"]],
      ["Hubo un turno cancelado", ["un"]],
      ["Faltó la mitad de los turnos", ["mitad"]],
      ["Ganaste el doble de ingresos", ["doble"]],
      ["Vinieron media docena de clientes", ["media docena"]],
      ["Una docena de turnos", ["docena"]],
      ["Vino un par de clientes", ["par"]],
      ["Una decena de clientes", ["decena"]],
      ["Cientos de clientes", ["cientos"]],
      ["Perdiste cuarenta lucas", ["cuarenta lucas"]],
      ["Perdiste una luca", ["una luca"]],
    ] as const) {
      expect(numerosInventados(texto, e)).toEqual(esperado);
    }
    // si la cantidad está en la entrada, vale
    const con1 = conTurnos(1, 6);
    expect(numerosInventados("Hubo un turno y media docena de clientes", con1)).toEqual([]);
  });
});

describe("numerosInventados: formatos que esconden montos", () => {
  it("miles con espacio, espacio duro, espacio fino o salto de línea son un solo monto", () => {
    for (const sep of [" ", "\u00a0", "\u202f", "\u2009", "\n"]) {
      expect(numerosInventados(`Perdiste $40${sep}000`, BASE)).toEqual(["$40000"]);
      expect(numerosInventados(`Perdiste $63${sep}000`, BASE)).toEqual([]);
    }
    expect(extraerNumeros("$1 250 000").flatMap((n) => n.valores)).toEqual([1250000]);
    // una hora o un decimal no se pegan con lo que sigue
    expect(extraerNumeros("a las 18:00 300").flatMap((n) => n.valores)).toEqual([1800, 300]);
  });

  it("lucas, palos y k son multiplicadores; los mangos son pesos", () => {
    expect(extraerNumeros("40 lucas").flatMap((n) => n.valores)).toEqual([40000]);
    expect(extraerNumeros("una luca").flatMap((n) => n.valores)).toEqual([1000]);
    expect(extraerNumeros("4 palos").flatMap((n) => n.valores)).toEqual([4000000]);
    expect(extraerNumeros("1,5 palos").flatMap((n) => n.valores)).toEqual([1500000]);
    expect(extraerNumeros("40k").flatMap((n) => n.valores)).toEqual([40000]);
    expect(extraerNumeros("41 mangos").flatMap((n) => n.valores)).toEqual([41]);
    expect(numerosInventados("Perdiste 40 lucas", BASE)).toEqual(["40 lucas"]);
    expect(numerosInventados("Perdiste 63 lucas", BASE)).toEqual([]);
    expect(numerosInventados("Ganaste 4 palos", BASE)).toEqual(["4 palos"]);
    expect(numerosInventados("Perdiste 41 mangos", BASE)).toEqual(["41"]);
  });

  it("markdown dentro de un compuesto no lo parte: «treinta *y* nueve» es 39", () => {
    expect(numerosInventados("Hubo treinta *y* nueve turnos", BASE)).toEqual(["treinta y nueve"]);
    expect(numerosInventados("Hubo *treinta y nueve* turnos", BASE)).toEqual(["treinta y nueve"]);
  });

  it("los ordinales y los números romanos no son cantidades: se ignoran", () => {
    expect(numerosInventados("El primero, el segundo y el tercero; siglo XX", BASE)).toEqual([]);
  });
});

describe("numerosInventados: dígitos no ASCII y porcentajes", () => {
  it("cualquier dígito decimal no ASCII se marca como inventado", () => {
    expect(numerosInventados("Faltaron ٤٧ personas", BASE)).toEqual(["٤٧"]);
    expect(numerosInventados("Faltaron ९ personas", BASE)).toEqual(["९"]);
    expect(numerosInventados("Perdiste $٦٣.٠٠٠", BASE)).not.toEqual([]);
    expect(numerosInventados("Faltaron 4٧ personas", BASE)).not.toEqual([]);
  });

  it("el % solo vale para campos de porcentaje: un conteo de 9 no valida «9%»", () => {
    expect(numerosInventados("El 9% de los turnos", BASE)).toEqual(["9%"]);
    expect(numerosInventados("Subió 40%", BASE)).toEqual(["40%"]);
    expect(numerosInventados("Seña del 3%", BASE)).toEqual(["3%"]);
    // los porcentajes reales siguen valiendo, y los conteos sin % también
    expect(numerosInventados("Ocupación 62%, ausentismo 18,4% y +12,5%", BASE)).toEqual([]);
    expect(numerosInventados("Faltaron 9 personas, 62 de ocupación", BASE)).toEqual([]);
  });

  it("el porcentaje de seña de la config es un campo de porcentaje", () => {
    const e: EntradaResumen = { ...BASE, config: { sena: { activa: true, porcentaje: 30 } } };
    expect(numerosInventados("Seña del 30%", e)).toEqual([]);
    expect(numerosInventados("Seña del 30%", BASE)).toEqual(["30%"]);
  });
});
