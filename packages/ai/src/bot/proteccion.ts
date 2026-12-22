/**
 * Defensas determinísticas sobre el texto que el bot le manda al cliente (S3, S4). El modelo NUNCA escribe
 * links: el mensaje del link de seña lo arma el código (`linkSena` en `ResultadoBot`). Por eso cualquier
 * token con forma de URL o de dominio en lo que escribe el modelo se rechaza, sin lista de TLDs ni lista
 * de URLs permitidas:
 * - marca blanca: «Turnia» (también ofuscado) se reemplaza por el nombre del negocio.
 */

const INV_CLASE = "\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF";
const INVISIBLES = new RegExp(`[${INV_CLASE}]`, "gu");
const UN_INVISIBLE = new RegExp(`^[${INV_CLASE}]$`, "u");

/** TLDs que solo se usan para reconocer «punto com» escrito con palabras; la detección en sí no depende de ninguna lista. */
const TLDS_EN_PALABRAS =
  "com|net|org|ar|io|co|me|app|dev|xyz|info|biz|link|site|online|shop|store|lol|gg|zip|xxx|tv|ly";

/** Texto normalizado para detectar links: NFKC, sin invisibles, puntos y «[.]» unificados. */
function normalizarParaLinks(texto: string): string {
  let t = texto.normalize("NFKC").replace(INVISIBLES, "");
  t = t.replace(/[。｡．]/gu, ".");
  // «evil[.]example», «evil(.)example», «evil [dot] example», «evil{punto}example»
  t = t.replace(/\s*[[({<]\s*(?:\.|dot|punto)\s*[\])}>]\s*/giu, ".");
  // «evil . example», «evil .example»
  t = t.replace(/(?<=[\p{L}\p{N}])\s+\.\s*(?=[\p{L}\p{N}])/gu, ".");
  // «evil dot example» («dot» casi no existe en español); «punto» solo seguido de un TLD común
  t = t.replace(/(?<=[\p{L}\p{N}])\s+dot\s+(?=\p{L}{2})/giu, ".");
  t = t.replace(
    new RegExp(
      `(?<=[\\p{L}\\p{N}])\\s+punto\\s+(?=(?:${TLDS_EN_PALABRAS})(?![\\p{L}\\p{N}]))`,
      "giu",
    ),
    ".",
  );
  return t;
}

const FINAL_URL = /[.,;:!?¡¿"'»”’*_~]+$/u;
/** Esquema explícito (http, ftp, whatsapp://…) o esquemas peligrosos sin «//». */
const URL_ESQUEMA_RE =
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+|\b(?:javascript|data|vbscript|mailto):[^\s"'<>)\]]+/giu;
/** Token con forma `label(.label)+` (con puerto o ruta opcionales), email o IP. */
const TOKEN_RE =
  /(?<![\p{L}\p{N}_-])[\p{L}\p{N}_-][\p{L}\p{N}_.@+-]*\.[\p{L}\p{N}-]+(?::\d{1,5})?(?:[/?#][^\s"'<>)\]]*)?/gu;

interface AnalisisToken {
  enlace: boolean;
  /** Dominio «pelado» (`listo.es`): se puede neutralizar con un espacio. Con ruta, puerto, www, email o IP, no. */
  pelado: boolean;
}

function analizar(token: string): AnalisisToken {
  const limpio = token.replace(FINAL_URL, "");
  const corte = limpio.search(/[/?#]/);
  const hostPuerto = corte === -1 ? limpio : limpio.slice(0, corte);
  const conPuerto = /:\d+$/.test(hostPuerto);
  const host = hostPuerto.replace(/:\d+$/, "").toLowerCase();
  const sinPelar = conPuerto || corte !== -1;
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => l === "")) return { enlace: false, pelado: false };
  const tld = labels[labels.length - 1] ?? "";
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return { enlace: true, pelado: false }; // IP literal
  if (host.includes("@")) {
    return { enlace: /\.[\p{L}]{2,}$/u.test(host), pelado: false }; // email
  }
  // The TLD counts if it STARTS with 2+ letters: linkifiers (e.g. Android's Patterns.WEB_URL) end the host
  // at a word boundary, so "evil.lol-" or "evil.lol-x" still links "evil.lol".
  if (!(/^\p{L}{2,}/u.test(tld) || /^xn--[a-z0-9-]+$/.test(tld))) {
    return { enlace: false, pelado: false };
  }
  return { enlace: true, pelado: !sinPelar && labels[0] !== "www" };
}

/**
 * Tokens del texto que parecen un link: esquemas, `www.`, emails, IPs y cualquier `label(.label)+` cuyo
 * último label tenga al menos 2 letras (IDN y punycode incluidos), con cualquier TLD y también ofuscados
 * («evil[.]lol», «evil . lol», «evil dot lol»). Precios, horas, fechas y abreviaturas («$3.000», «15.30 hs»,
 * «12.12.2026», «S.A.», «Dr. Pérez») no cuentan.
 */
export function enlacesNoVerificados(texto: string): string[] {
  const norm = normalizarParaLinks(texto);
  const malos: string[] = [];
  const resto = norm.replace(URL_ESQUEMA_RE, (url) => {
    malos.push(url);
    return " ";
  });
  for (const m of resto.matchAll(TOKEN_RE)) {
    if (analizar(m[0]).enlace) malos.push(m[0]);
  }
  return malos;
}

/**
 * Transformación mínima y segura de un texto con falsos positivos («listo.es» → «listo. es»): se inserta un
 * espacio después de cada punto de un dominio pelado, que WhatsApp ya no convierte en link. Si hay algo que
 * sí es un link de verdad (esquema, `www.`, email, IP, ruta o puerto), `seguro` es `false` y el llamador
 * tiene que descartar el texto. Un texto sin tokens de este tipo vuelve intacto.
 */
export function neutralizarEnlaces(texto: string): { texto: string; seguro: boolean } {
  if (enlacesNoVerificados(texto).length === 0) return { texto, seguro: true };
  const norm = normalizarParaLinks(texto);
  if (new RegExp(URL_ESQUEMA_RE.source, "iu").test(norm)) return { texto: norm, seguro: false };
  let seguro = true;
  const salida = norm.replace(TOKEN_RE, (token) => {
    const a = analizar(token);
    if (!a.enlace) return token;
    if (!a.pelado) {
      seguro = false;
      return token;
    }
    const limpio = token.replace(FINAL_URL, "");
    return `${limpio.replace(/\./g, ". ")}${token.slice(limpio.length)}`;
  });
  return { texto: salida, seguro: seguro && enlacesNoVerificados(salida).length === 0 };
}

// --- Marca blanca -----------------------------------------------------------------------------

/** Letras parecidas (cirílico, griego, versalitas, rayadas, sin punto) y sustituciones tipo leet → letra latina. */
const HOMOGLIFOS: Record<string, string> = {
  // cirílico
  а: "a",
  е: "e",
  о: "o",
  р: "p",
  с: "c",
  у: "y",
  х: "x",
  і: "i",
  ї: "i",
  ј: "j",
  ѕ: "s",
  к: "k",
  м: "m",
  т: "t",
  г: "r",
  п: "n",
  и: "u",
  н: "h",
  // griego
  α: "a",
  ο: "o",
  ρ: "p",
  ι: "i",
  ν: "v",
  η: "n",
  υ: "u",
  τ: "t",
  κ: "k",
  ϲ: "c",
  ѵ: "v",
  // latinas raras: i sin punto, T rayada, versalitas
  ı: "i",
  ŧ: "t",
  ʈ: "t",
  ᴛ: "t",
  ᴜ: "u",
  ʀ: "r",
  ɴ: "n",
  ɪ: "i",
  ᴀ: "a",
  // leet
  "!": "i",
  "|": "i",
  "1": "i",
  "¡": "i",
  "@": "a",
  "4": "a",
  "7": "t",
};
const GAP = "[^a-z]{0,12}";
const MARCA_FUENTE = `t${GAP}u${GAP}r${GAP}n${GAP}i${GAP}a`;

/** Letras de círculos/cuadrados negativos (🅐–🅩, 🅰–🆉) que NFKC no descompone. */
function letraEnmarcada(ch: string): string | undefined {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x1f150 && cp <= 0x1f169) return String.fromCharCode(97 + cp - 0x1f150);
  if (cp >= 0x1f170 && cp <= 0x1f189) return String.fromCharCode(97 + cp - 0x1f170);
  return undefined;
}

/** Una unidad del texto original y su forma plegada (minúscula, sin acentos, sin homoglifos). */
function plegar(texto: string): { plano: string; origen: number[] } {
  let plano = "";
  const origen: number[] = [];
  let i = 0;
  for (const ch of texto) {
    const desde = i;
    i += ch.length;
    if (UN_INVISIBLE.test(ch)) continue;
    const base = letraEnmarcada(ch) ?? ch.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    for (const c of base) {
      const f = HOMOGLIFOS[c] ?? c;
      plano += f;
      for (let k = 0; k < f.length; k++) origen.push(desde);
    }
  }
  return { plano, origen };
}

/** Coincidencias con límite de palabra al inicio: «Saturnia» no cuenta; «miTurnia» (CamelCase) sí. */
function coincidencias(texto: string): { ini: number; fin: number }[] {
  const { plano, origen } = plegar(texto);
  const res: { ini: number; fin: number }[] = [];
  let cursor = 0;
  // Regex nueva por llamada: una global compartida arrastra `lastIndex` entre usos.
  for (const m of plano.matchAll(new RegExp(MARCA_FUENTE, "g"))) {
    const ini = origen[m.index] ?? 0;
    const ultimo = origen[m.index + m[0].length - 1] ?? ini;
    const fin = ultimo + String.fromCodePoint(texto.codePointAt(ultimo) ?? 0x20).length;
    if (ini < cursor) continue;
    const previo = [...texto.slice(0, ini)].pop() ?? "";
    const actual = String.fromCodePoint(texto.codePointAt(ini) ?? 0x20);
    const camel = /\p{Ll}/u.test(previo) && /\p{Lu}/u.test(actual);
    if (/\p{L}/u.test(previo) && !camel) continue;
    res.push({ ini, fin });
    cursor = fin;
  }
  return res;
}

/** ¿Nombra a Turnia, aunque sea espaciado, con homoglifos, leet o caracteres invisibles? */
export function mencionaMarca(texto: string): boolean {
  return coincidencias(texto).length > 0;
}

/** Reemplaza cada mención de Turnia (incluidas las ofuscadas) por el nombre del negocio. */
export function reemplazarMarca(texto: string, nombreNegocio: string): string {
  let salida = "";
  let cursor = 0;
  for (const { ini, fin } of coincidencias(texto)) {
    salida += texto.slice(cursor, ini) + nombreNegocio;
    cursor = fin;
  }
  return salida + texto.slice(cursor);
}
