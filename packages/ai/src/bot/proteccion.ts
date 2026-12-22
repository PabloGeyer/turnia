/**
 * Defensas determinísticas sobre el texto que el bot le manda al cliente (S3, S4):
 * - marca blanca: «Turnia» (también ofuscado) se reemplaza por el nombre del negocio;
 * - links: cualquier token que parezca una URL o un dominio se descarta salvo que sea EXACTAMENTE
 *   una URL que devolvió el motor en esta conversación.
 */

const INV_CLASE = "\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF";
const INVISIBLES = new RegExp(`[${INV_CLASE}]`, "gu");
const UN_INVISIBLE = new RegExp(`^[${INV_CLASE}]$`, "u");

const TLDS_CONOCIDOS = new Set(
  (
    "com net org edu gov mil int info biz name pro mobi app dev io ai co me ly gl gd gy tv cc ws to " +
    "xyz top site online link click shop store tech cloud page live icu club vip buzz work fun " +
    "tk ml ga cf gq su ru cn in pw sh is fm am sx cx bz la lc vc ar es br cl uy mx pe py bo ve ec " +
    "us uk de fr it nl pt se no fi dk pl ch at be jp kr tw hk au nz za example test invalid localhost " +
    "onion local lan internal"
  ).split(" "),
);

/** Dominios que acortan o redirigen: se bloquean aunque vengan sin esquema ni TLD «raro». */
const ACORTADORES = new Set([
  "bit.ly",
  "t.co",
  "tinyurl.com",
  "goo.gl",
  "is.gd",
  "cutt.ly",
  "rb.gy",
  "ow.ly",
  "wa.me",
  "t.me",
  "shorturl.at",
  "buff.ly",
  "rebrand.ly",
]);

/** Texto normalizado para detectar links: NFKC, sin invisibles, puntos y «[.]» unificados. */
function normalizarParaLinks(texto: string): string {
  let t = texto.normalize("NFKC").replace(INVISIBLES, "");
  t = t.replace(/[。｡．]/gu, ".");
  const tlds = [...TLDS_CONOCIDOS].join("|");
  // «evil[.]example», «evil(.)example», «evil [dot] example», «evil{punto}example»
  t = t.replace(/\s*[[({<]\s*(?:\.|dot|punto)\s*[\])}>]\s*/giu, ".");
  // «evil . example»
  t = t.replace(/(?<=[\p{L}\p{N}])\s+\.\s+(?=[\p{L}\p{N}])/gu, ".");
  // «evil .example» (solo si lo que sigue es un TLD conocido)
  t = t.replace(
    new RegExp(`(?<=[\\p{L}\\p{N}])\\s+\\.(?=(?:${tlds})(?![\\p{L}\\p{N}]))`, "giu"),
    ".",
  );
  // «evil dot com», «evil punto com»
  t = t.replace(
    new RegExp(`(?<=[\\p{L}\\p{N}])\\s+(?:dot|punto)\\s+(?=(?:${tlds})(?![\\p{L}\\p{N}]))`, "giu"),
    ".",
  );
  return t;
}

const FINAL_URL = /[.,;:!?¡¿"'»”’]+$/u;
/** Esquema explícito (http, ftp, whatsapp://…) o esquemas peligrosos sin «//». */
const URL_ESQUEMA_RE =
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+|\b(?:javascript|data|vbscript|mailto):[^\s"'<>)\]]+/giu;
/** Token con forma de dominio (a.b), email, IP o ruta. Se evalúa luego con `pareceEnlace`. */
const TOKEN_RE =
  /(?<![\p{L}\p{N}_-])[\p{L}\p{N}_-][\p{L}\p{N}_.@+-]*\.[\p{L}\p{N}-]+(?::\d{1,5})?(?:[/?#][^\s"'<>)\]]*)?/gu;

function pareceEnlace(token: string): boolean {
  const limpio = token.replace(FINAL_URL, "");
  const corte = limpio.search(/[/?#]/);
  const hostPuerto = corte === -1 ? limpio : limpio.slice(0, corte);
  const tienePath = corte !== -1;
  const host = hostPuerto.replace(/:\d+$/, "").toLowerCase();
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => l === "")) return false;
  const tld = labels[labels.length - 1] ?? "";
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true; // IP literal
  if (host.includes("@")) return /\.[\p{L}]{2,}$/u.test(host); // email
  if (labels[0] === "www") return true;
  if (labels.some((l) => l.startsWith("xn--"))) return true; // punycode
  if (ACORTADORES.has(host)) return true;
  if (TLDS_CONOCIDOS.has(tld)) return true;
  if (/^\p{L}{2,}$/u.test(tld) && tienePath) return true;
  return false;
}

/** URLs (con esquema) que aparecen en un texto, sin la puntuación final. */
export function extraerUrls(texto: string): string[] {
  return (texto.normalize("NFKC").replace(INVISIBLES, "").match(URL_ESQUEMA_RE) ?? []).map((u) =>
    u.replace(FINAL_URL, ""),
  );
}

/**
 * Devuelve los tokens del texto que parecen un link y no son EXACTAMENTE una de las URLs
 * `permitidas` (las que devolvió el motor). Un prefijo o una extensión de una URL permitida no
 * cuenta como permitida.
 */
export function enlacesNoVerificados(texto: string, permitidas: Iterable<string>): string[] {
  const ok = new Set(permitidas);
  const norm = normalizarParaLinks(texto);
  const malos: string[] = [];
  // 1. URLs con esquema: solo pasan las idénticas a una del motor.
  const resto = norm.replace(URL_ESQUEMA_RE, (url) => {
    if (!ok.has(url.replace(FINAL_URL, ""))) malos.push(url);
    return " ";
  });
  // 2. Tokens con forma de dominio, email o IP, con o sin esquema.
  for (const m of resto.matchAll(TOKEN_RE)) {
    if (pareceEnlace(m[0])) malos.push(m[0]);
  }
  return malos;
}

// --- Marca blanca -----------------------------------------------------------------------------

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
};
const MARCA = /t[^a-z0-9]{0,3}u[^a-z0-9]{0,3}r[^a-z0-9]{0,3}n[^a-z0-9]{0,3}i[^a-z0-9]{0,3}a/g;

/** Una unidad del texto original y su forma plegada (minúscula, sin acentos, sin homoglifos). */
function plegar(texto: string): { plano: string; origen: number[] } {
  let plano = "";
  const origen: number[] = [];
  let i = 0;
  for (const ch of texto) {
    const desde = i;
    i += ch.length;
    if (UN_INVISIBLE.test(ch)) continue;
    const base = ch.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    for (const c of base) {
      const f = HOMOGLIFOS[c] ?? c;
      plano += f;
      for (let k = 0; k < f.length; k++) origen.push(desde);
    }
  }
  return { plano, origen };
}

/** ¿Nombra a Turnia, aunque sea espaciado, con homoglifos o caracteres invisibles? */
export function mencionaMarca(texto: string): boolean {
  MARCA.lastIndex = 0;
  return MARCA.test(plegar(texto).plano);
}

/** Reemplaza cada mención de Turnia (incluidas las ofuscadas) por el nombre del negocio. */
export function reemplazarMarca(texto: string, nombreNegocio: string): string {
  const { plano, origen } = plegar(texto);
  let salida = "";
  let cursor = 0;
  for (const m of plano.matchAll(MARCA)) {
    const ini = origen[m.index] ?? 0;
    const ultimo = origen[m.index + m[0].length - 1] ?? ini;
    // El último carácter plegado puede ser parte de una unidad original más larga.
    const fin = ultimo + (String.fromCodePoint(texto.codePointAt(ultimo) ?? 0x20).length || 1);
    if (ini < cursor) continue;
    salida += texto.slice(cursor, ini) + nombreNegocio;
    cursor = fin;
  }
  return salida + texto.slice(cursor);
}
