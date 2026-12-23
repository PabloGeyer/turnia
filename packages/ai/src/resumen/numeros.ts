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
  /(\$\s?)?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?::(\d{2}))?(\s?(?:mil|millones?|k|lucas?|palos?)(?![\p{L}\d]))?(\s?%)?/giu;

/** Unidades 2–9 (con «uno/una/un» van aparte: solo cuentan como 1 junto a un sustantivo contable). */
const UNIDADES: Record<string, number> = {
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
};
/** 10–29 (una sola palabra). */
const HASTA_VEINTINUEVE: Record<string, number> = {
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
  veintiun: 21,
  veintiuna: 21,
  veintidos: 22,
  veintitres: 23,
  veinticuatro: 24,
  veinticinco: 25,
  veintiseis: 26,
  veintisiete: 27,
  veintiocho: 28,
  veintinueve: 29,
};
const DECENAS: Record<string, number> = {
  treinta: 30,
  cuarenta: 40,
  cincuenta: 50,
  sesenta: 60,
  setenta: 70,
  ochenta: 80,
  noventa: 90,
};
const CENTENAS: Record<string, number> = {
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
/** Palabras que son una cantidad por sí solas. */
const SUELTAS: Record<string, number> = { cero: 0 };
/** «un/uno/una» valen 1 solo si les sigue uno de estos sustantivos contables (lista cerrada): «una persona», no «una promo». */
const UNO = new Set(["un", "uno", "una"]);
const CONTABLES = new Set([
  "persona",
  "personas",
  "cliente",
  "clientes",
  "turno",
  "turnos",
  "reserva",
  "reservas",
  "ausencia",
  "ausencias",
  "cancelacion",
  "cancelaciones",
  "hora",
  "horas",
  "dia",
  "dias",
]);
/** «la mitad / el doble / una docena / un par / una decena / cientos» cuentan solo seguidos de «de [los/las…] <cantidad>». */
const CANTIDAD_DE: Record<string, number | null> = {
  mitad: 0.5,
  doble: 2,
  docena: 12,
  decena: 10,
  par: 2,
  cientos: null,
};
const SE_CUENTAN = new Set([...CONTABLES, "ingresos", "plata", "pesos", "ventas", "senas"]);
const DETERMINANTES_PLURAL = new Set([
  "los",
  "las",
  "tus",
  "sus",
  "mis",
  "esos",
  "esas",
  "estos",
  "estas",
]);
const LUCAS = new Set(["luca", "lucas"]);
const PALOS = new Set(["palo", "palos"]);
const ES_PALABRA_NUMERICA = new Set([
  ...Object.keys(UNIDADES),
  ...Object.keys(HASTA_VEINTINUEVE),
  ...Object.keys(DECENAS),
  ...Object.keys(CENTENAS),
  ...Object.keys(SUELTAS),
  ...UNO,
  ...Object.keys(CANTIDAD_DE),
  "media",
  "mil",
  "millon",
  "millones",
]);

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

/**
 * Números escritos con letras, completos: «treinta y nueve» es 39 (no 30 y 9), «ciento veinte» 120, «dos mil quinientos» 2500,
 * «veintiún» 21, «cuarenta lucas» 40.000. «un/uno/una» valen 1 SOLO junto a un sustantivo contable de una lista cerrada (`CONTABLES`: persona,
 * cliente, turno, reserva, ausencia, cancelación, hora, día): «una persona» sí, «una promo», «una semana buena», «una vez» no.
 * «mitad / doble / docena / media docena / un par / decena / cientos» cuentan solo seguidos de «de [los/las…] <cantidad>» («la mitad
 * de los turnos»; «la mitad de la semana» no). Los ordinales («primero») y los números romanos NO son cantidades: se ignoran. Un «mil» o «millones» pegado a una cifra ya se
 * contó con la cifra («63 mil»). `plano` va en minúsculas y sin acentos.
 */
function numerosEnLetras(plano: string): NumeroEncontrado[] {
  const palabras = [...plano.matchAll(/[\p{L}\p{Nd}]+/gu)].map((m) => ({
    w: m[0],
    ini: m.index ?? 0,
    fin: (m.index ?? 0) + m[0].length,
  }));
  const res: NumeroEncontrado[] = [];
  let i = 0;
  while (i < palabras.length) {
    const primera = palabras[i];
    if (!primera || !ES_PALABRA_NUMERICA.has(primera.w)) {
      i++;
      continue;
    }
    if (
      (primera.w === "mil" || primera.w.startsWith("millon")) &&
      /\d$/.test(plano.slice(0, primera.ini).trimEnd())
    ) {
      i++;
      continue;
    }
    if (primera.w in SUELTAS) {
      res.push(letras(primera.w, SUELTAS[primera.w] ?? 0));
      i++;
      continue;
    }
    const junto = (k: number) => {
      const a = palabras[k];
      const b = palabras[k + 1];
      return a && b && /^\s+$/.test(plano.slice(a.fin, b.ini)) ? b : undefined;
    };
    // «de [los/las…] <cantidad>»: lo que sigue a «mitad», «docena»… para que cuente como cantidad.
    const esCantidad = (k: number): boolean => {
      const de = junto(k);
      if (de?.w !== "de") return false;
      const x = junto(k + 1);
      const sustantivo = x && DETERMINANTES_PLURAL.has(x.w) ? junto(k + 2) : x;
      return sustantivo !== undefined && SE_CUENTAN.has(sustantivo.w);
    };
    if (UNO.has(primera.w)) {
      const sig = junto(i);
      if (sig && LUCAS.has(sig.w)) {
        res.push(letras(`${primera.w} ${sig.w}`, 1000));
        i += 2;
        continue;
      }
      if (sig && PALOS.has(sig.w)) {
        res.push(letras(`${primera.w} ${sig.w}`, 1000000));
        i += 2;
        continue;
      }
      if (sig && CONTABLES.has(sig.w)) res.push(letras(primera.w, 1));
      i++;
      continue;
    }
    if (primera.w === "media") {
      const doc = junto(i);
      if (doc?.w === "docena" && esCantidad(i + 1)) {
        res.push(letras("media docena", 6));
        i += 2;
      } else i++;
      continue;
    }
    if (primera.w in CANTIDAD_DE) {
      if (esCantidad(i)) {
        const v = CANTIDAD_DE[primera.w];
        res.push({ ...letras(primera.w, 0), valores: v === null || v === undefined ? [] : [v] });
      }
      i++;
      continue;
    }
    let total = 0;
    let grupo = 0; // lo que va debajo de 1000
    let conMil = false;
    let ultimaFueDecena = false;
    let j = i;
    let fin = primera.fin;
    while (j < palabras.length) {
      const p = palabras[j];
      if (!p) break;
      if (j > i && !/^\s+$/.test(plano.slice(palabras[j - 1]?.fin ?? 0, p.ini))) break;
      const w = p.w;
      const sinDecena = grupo % 100 === 0;
      if (w in CENTENAS && grupo % 1000 === 0) {
        grupo += CENTENAS[w] ?? 0;
        ultimaFueDecena = false;
      } else if (w in HASTA_VEINTINUEVE && sinDecena) {
        grupo += HASTA_VEINTINUEVE[w] ?? 0;
        ultimaFueDecena = false;
      } else if (w in DECENAS && sinDecena) {
        grupo += DECENAS[w] ?? 0;
        ultimaFueDecena = true;
      } else if (w in UNIDADES && sinDecena) {
        grupo += UNIDADES[w] ?? 0;
        ultimaFueDecena = false;
      } else if (w === "y" && ultimaFueDecena) {
        const sig = palabras[j + 1];
        const unidad = sig && (sig.w in UNIDADES || UNO.has(sig.w)) && grupo % 10 === 0;
        if (!sig || !unidad || !/^\s+$/.test(plano.slice(p.fin, sig.ini))) break;
        grupo += UNO.has(sig.w) ? 1 : (UNIDADES[sig.w] ?? 0);
        ultimaFueDecena = false;
        j++;
        fin = sig.fin;
        j++;
        continue;
      } else if (w === "mil" && !conMil && total === 0) {
        total += (grupo === 0 ? 1 : grupo) * 1000;
        grupo = 0;
        conMil = true;
        ultimaFueDecena = false;
      } else if ((w === "millon" || w === "millones") && total === 0 && !conMil) {
        total += (grupo === 0 ? 1 : grupo) * 1000000;
        grupo = 0;
        ultimaFueDecena = false;
      } else {
        break;
      }
      fin = p.fin;
      j++;
    }
    let valor = total + grupo;
    const mult = palabras[j];
    const antes = palabras[j - 1];
    if (
      mult &&
      antes &&
      (LUCAS.has(mult.w) || PALOS.has(mult.w)) &&
      /^\s+$/.test(plano.slice(antes.fin, mult.ini))
    ) {
      valor *= LUCAS.has(mult.w) ? 1000 : 1000000;
      fin = mult.fin;
      j++;
    }
    res.push(letras(plano.slice(primera.ini, fin), valor));
    i = Math.max(j, i + 1);
  }
  return res;
}

function letras(crudo: string, valor: number): NumeroEncontrado {
  return { crudo, tipo: "palabra", valores: [valor], escala: 1, porcentaje: false };
}

/** Extrae todas las cifras de un texto, con cualquier formato soportado. */
export function extraerNumeros(texto: string): NumeroEncontrado[] {
  const t = texto
    .normalize("NFKC")
    // Énfasis de markdown dentro de un número o un compuesto («treinta *y* nueve»).
    .replace(/[*_~`]/g, "")
    // Miles con espacio (espacio duro/fino ya vienen como espacio por NFKC) o salto de línea: «$40 000», «40\n000».
    .replace(/(?<![\d.,:])\d{1,3}(?:[ \t\r\n]+\d{3}(?!\d))+/g, (g) => g.replace(/[ \t\r\n]+/g, ""));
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
    const escala =
      mult === "" ? 1 : mult.startsWith("mill") || mult.startsWith("palo") ? 1000000 : 1000;
    res.push({
      crudo: m[0].trim(),
      tipo: "numero",
      valores: interpretar(base).map((v) => v * escala),
      escala,
      porcentaje: m[5] !== undefined,
    });
  }
  res.push(...numerosEnLetras(sinAcentos(t.toLowerCase())));
  // Cualquier dígito decimal que no sea ASCII (árabe-índico, devanagari…) no se interpreta: es inventado.
  for (const m of texto.matchAll(/\p{Nd}+/gu)) {
    if (/[^0-9]/.test(m[0])) {
      res.push({ crudo: m[0], tipo: "numero", valores: [], escala: 1, porcentaje: false });
    }
  }
  return res;
}

interface Permitidos {
  numeros: number[];
  /** Solo los campos de porcentaje (`pct`, `…Pct`, `porcentaje`): únicos que validan una cifra con «%». */
  pct: number[];
  horas: Set<number>;
}

const CAMPO_PORCENTAJE_RE = /pct|porcentaje/i;

function recolectar(valor: unknown, acc: Permitidos, esPct = false): void {
  const agregar = (v: number) => {
    acc.numeros.push(v);
    if (esPct) acc.pct.push(v);
  };
  if (typeof valor === "number" && Number.isFinite(valor)) agregar(Math.abs(valor));
  else if (typeof valor === "string") {
    for (const n of extraerNumeros(valor)) {
      if (n.tipo === "hora") {
        const v = n.valores[0] ?? 0;
        acc.horas.add(v);
        acc.numeros.push(Math.floor(v / 100), v % 100);
      } else for (const v of n.valores) agregar(Math.abs(v));
    }
  } else if (Array.isArray(valor)) for (const v of valor) recolectar(v, acc, esPct);
  else if (valor && typeof valor === "object") {
    for (const [k, v] of Object.entries(valor)) {
      recolectar(v, acc, esPct || CAMPO_PORCENTAJE_RE.test(k));
    }
  }
}

/** Números que el resumen puede decir: métricas y config (el período solo vale escrito como fecha, el nombre no vale). */
function permitidos(entrada: EntradaResumen): Permitidos {
  const acc: Permitidos = { numeros: [], pct: [], horas: new Set() };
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

const MARCA_NOMBRE = " \uE000 ";

function escaparRegExp(t: string): string {
  return t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Nombres que pueden aparecer en el resumen y cuyas cifras no cuentan como datos. Solo se exime la aparición EXACTA del nombre
 * completo, entre límites: sin letra ni dígito pegados, ni «.»/«,» que lo unan a otra cifra («$64.000» no contiene el nombre «64»). Un
 * nombre sin letras (solo cifras o símbolos) no se exime nunca. Cada aparición se cambia por una marca neutra rodeada de espacios, así
 * que quitar el nombre no puede unir ni partir una cifra.
 */
function sinNombres(texto: string, nombres: string[]): string {
  let t = texto;
  for (const n of [...nombres].sort((a, b) => b.length - a.length)) {
    const nombre = n.trim();
    if (nombre === "" || !/\p{L}/u.test(nombre)) continue;
    const re = new RegExp(
      `(?<![\\p{L}\\p{Nd}])(?<!\\p{Nd}[.,])${escaparRegExp(nombre)}(?![\\p{L}\\p{Nd}])(?![.,]\\p{Nd})`,
      "gu",
    );
    t = t.replace(re, MARCA_NOMBRE);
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
    const ok =
      n.tipo === "hora"
        ? p.horas.has(n.valores[0] ?? -1)
        : coincide(n, n.porcentaje ? p.pct : p.numeros);
    if (!ok) malos.push(n.crudo);
  }
  return malos;
}
