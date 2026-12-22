/**
 * Verificación de números del resumen semanal: TODA cifra que el modelo escriba tiene que salir de la
 * entrada. Se extraen montos, porcentajes, cantidades, horas y números escritos con letras, se
 * normalizan los formatos («$63.000», «63 mil», «12,5 %») y se comparan con los valores de la entrada.
 */
import type { EntradaResumen } from "./tipos.js";

export interface NumeroEncontrado {
  /** Texto tal cual apareció. */
  crudo: string;
  tipo: "numero" | "hora" | "palabra";
  /** Interpretaciones posibles (un «1,500» es ambiguo). */
  valores: number[];
  escala: 1 | 1000 | 1000000;
  porcentaje: boolean;
}

const NUM_RE =
  /(\$\s?)?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?::(\d{2}))?(\s?(?:mil|millones?|k)(?![\p{L}\d]))?(\s?%)?/giu;

const PALABRAS: Record<string, number> = {
  cero: 0,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
  trece: 13,
  catorce: 14,
  quince: 15,
  dieciseis: 16,
  diecisiete: 17,
  dieciocho: 18,
  diecinueve: 19,
  veinte: 20,
  veintiuno: 21,
  veintidos: 22,
  veintitres: 23,
  veinticuatro: 24,
  veinticinco: 25,
  veintiseis: 26,
  veintisiete: 27,
  veintiocho: 28,
  veintinueve: 29,
  treinta: 30,
  cuarenta: 40,
  cincuenta: 50,
  sesenta: 60,
  setenta: 70,
  ochenta: 80,
  noventa: 90,
  cien: 100,
  ciento: 100,
  doscientos: 200,
  trescientos: 300,
  cuatrocientos: 400,
  quinientos: 500,
  seiscientos: 600,
  setecientos: 700,
  ochocientos: 800,
  novecientos: 900,
};
const PALABRAS_RE = new RegExp(
  `(?<![\\p{L}\\d])(${Object.keys(PALABRAS).join("|")}|millon(?:es)?|mil)(?![\\p{L}\\d])`,
  "gu",
);

function sinAcentos(t: string): string {
  return t.normalize("NFKD").replace(/\p{M}/gu, "");
}

/** «1.234,56» → 1234.56; «63.000» → 63000; «12,5» → 12.5. Un separador con 3 dígitos detrás es ambiguo. */
function interpretar(s: string): number[] {
  const punto = s.lastIndexOf(".");
  const coma = s.lastIndexOf(",");
  if (punto !== -1 && coma !== -1) {
    const decimal = punto > coma ? "." : ",";
    const miles = decimal === "." ? "," : ".";
    return [Number(s.split(miles).join("").replace(decimal, "."))];
  }
  const sep = punto !== -1 ? "." : coma !== -1 ? "," : "";
  if (sep === "") return [Number(s)];
  const partes = s.split(sep);
  const ultima = partes[partes.length - 1] ?? "";
  const comoMiles = Number(partes.join(""));
  const comoDecimal = Number(`${partes.slice(0, -1).join("")}.${ultima}`);
  if (partes.length > 2) return [comoMiles];
  if (ultima.length === 3 && (partes[0] ?? "").length <= 3) {
    return sep === "." ? [comoMiles] : [comoMiles, comoDecimal];
  }
  return [comoDecimal];
}

/** Extrae todas las cifras de un texto, con cualquier formato soportado. */
export function extraerNumeros(texto: string): NumeroEncontrado[] {
  const t = texto.normalize("NFKC");
  const res: NumeroEncontrado[] = [];
  for (const m of t.matchAll(NUM_RE)) {
    const base = m[2] ?? "";
    if (m[3] !== undefined) {
      res.push({
        crudo: `${base}:${m[3]}`,
        tipo: "hora",
        valores: [Number(base) * 100 + Number(m[3])],
        escala: 1,
        porcentaje: false,
      });
      continue;
    }
    const mult = (m[4] ?? "").trim().toLowerCase();
    const escala = mult === "" ? 1 : mult.startsWith("mill") ? 1000000 : 1000;
    res.push({
      crudo: m[0].trim(),
      tipo: "numero",
      valores: interpretar(base).map((v) => v * escala),
      escala,
      porcentaje: m[5] !== undefined,
    });
  }
  // Números con letras: «nueve», «veinte». Un «mil» pegado a una cifra ya se contó arriba.
  const plano = sinAcentos(t.toLowerCase());
  for (const m of plano.matchAll(PALABRAS_RE)) {
    const palabra = m[1] ?? "";
    const antes = plano.slice(0, m.index).trimEnd();
    if ((palabra === "mil" || palabra.startsWith("millon")) && /\d$/.test(antes)) continue;
    const valor =
      palabra === "mil" ? 1000 : palabra.startsWith("millon") ? 1000000 : PALABRAS[palabra];
    if (valor === undefined) continue;
    res.push({ crudo: palabra, tipo: "palabra", valores: [valor], escala: 1, porcentaje: false });
  }
  return res;
}

interface Permitidos {
  numeros: number[];
  horas: Set<number>;
}

function recolectar(valor: unknown, acc: Permitidos): void {
  if (typeof valor === "number" && Number.isFinite(valor)) acc.numeros.push(Math.abs(valor));
  else if (typeof valor === "string") {
    for (const n of extraerNumeros(valor)) {
      if (n.tipo === "hora") {
        const v = n.valores[0] ?? 0;
        acc.horas.add(v);
        acc.numeros.push(Math.floor(v / 100), v % 100);
      } else for (const v of n.valores) acc.numeros.push(Math.abs(v));
    }
  } else if (Array.isArray(valor)) for (const v of valor) recolectar(v, acc);
  else if (valor && typeof valor === "object") {
    for (const v of Object.values(valor)) recolectar(v, acc);
  }
}

/** Números que el resumen puede decir: métricas y config (el período solo vale escrito como fecha, el nombre no vale). */
function permitidos(entrada: EntradaResumen): Permitidos {
  const acc: Permitidos = { numeros: [], horas: new Set() };
  recolectar(entrada.metricas, acc);
  recolectar(entrada.config, acc);
  return acc;
}

function coincide(n: NumeroEncontrado, a: number[]): boolean {
  return n.valores.some((c) =>
    a.some((x) => {
      if (n.escala === 1000) return Math.abs(c - x) <= 500; // «63 mil» redondea 63.250
      if (n.escala === 1000000) return Math.abs(c - x) <= 50000;
      if (!Number.isInteger(c)) return Math.abs(c - x) <= 0.051;
      return Number.isInteger(x) ? c === x : c === Math.round(x) || c === Math.floor(x);
    }),
  );
}

/** Nombres que pueden aparecer en el resumen y cuyas cifras no cuentan como datos. */
function sinNombres(texto: string, nombres: string[]): string {
  let t = texto;
  for (const n of [...nombres].sort((a, b) => b.length - a.length)) {
    if (n.trim() !== "") t = t.split(n).join(" ");
  }
  return t;
}

export const MESES = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];
const MES_ALT = MESES.join("|");
const FECHA_RANGO_RE = new RegExp(
  `(?<![\\p{L}\\d])del\\s+(\\d{1,2})\\s+al\\s+(\\d{1,2})(?:\\s+de\\s+(${MES_ALT}))?(?![\\d%.,:])`,
  "giu",
);
const FECHA_DIA_RE = new RegExp(
  `(?<![\\p{L}\\d])(?:el|al)\\s+(\\d{1,2})\\s+de\\s+(${MES_ALT})(?![\\d%.,:])`,
  "giu",
);

/** Saca del texto las fechas que coinciden con el período (día y mes); las demás quedan para verificarse. */
function sinFechasDelPeriodo(texto: string, periodo: EntradaResumen["periodo"]): string {
  const f = (iso: string) => {
    const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(iso);
    return m ? { mes: Number(m[1]), dia: Number(m[2]) } : undefined;
  };
  const d = f(periodo.desde);
  const h = f(periodo.hasta);
  const dias = new Set([d?.dia, h?.dia]);
  const meses = new Set([d?.mes, h?.mes]);
  const mesOk = (nombre: string | undefined) =>
    nombre === undefined || meses.has(MESES.indexOf(sinAcentos(nombre.toLowerCase())) + 1);
  return texto
    .replace(FECHA_RANGO_RE, (todo, a: string, b: string, mes: string | undefined) =>
      dias.has(Number(a)) && dias.has(Number(b)) && mesOk(mes) ? " " : todo,
    )
    .replace(FECHA_DIA_RE, (todo, a: string, mes: string) =>
      dias.has(Number(a)) && mesOk(mes) ? " " : todo,
    );
}

/**
 * Cifras del texto que NO salen de la entrada. Los números dentro del nombre del negocio se ignoran
 * (el nombre es un dato del dueño, pero no puede usarse para colar montos). Vacío = todo verificado.
 */
export function numerosInventados(
  texto: string,
  entrada: EntradaResumen,
  nombresExtra: string[] = [],
): string[] {
  const p = permitidos(entrada);
  const limpio = sinFechasDelPeriodo(
    sinNombres(texto, [entrada.negocio.nombre, ...nombresExtra]),
    entrada.periodo,
  );
  const malos: string[] = [];
  for (const n of extraerNumeros(limpio)) {
    const ok = n.tipo === "hora" ? p.horas.has(n.valores[0] ?? -1) : coincide(n, p.numeros);
    if (!ok) malos.push(n.crudo);
  }
  return malos;
}
