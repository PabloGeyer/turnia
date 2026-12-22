/**
 * Normalización a E.164 de celulares argentinos. El cliente se identifica por su número dentro de
 * cada negocio, así que cualquier forma de escribirlo (o el `wa_id` de WhatsApp) tiene que dar la
 * misma clave: `+549<área><número>` (10 dígitos nacionales).
 *
 * Formas aceptadas: `+54 9 11 5555-0000`, `011 15 5555-0000` (0 y 15 opcionales), `5491155550000`,
 * `541155550000` (wa_id histórico sin el 9), `1155550000`. El código de área es de 2 dígitos
 * (11), 3 o 4; con el «15» se lo deduce (11 → 2; si no, 3 y luego 4).
 */

export type ResultadoTelefono =
  | { ok: true; e164: string }
  | { ok: false; motivo: "telefono_invalido" };

const INVALIDO: ResultadoTelefono = { ok: false, motivo: "telefono_invalido" };

/** Quita el «15» de celular: `<área>15<número>` → `<área><número>` (12 dígitos → 10). */
function sinQuince(d: string): string | null {
  const largos = d.startsWith("11") ? [2] : [3, 4];
  for (const a of largos) {
    if (d.slice(a, a + 2) === "15") return d.slice(0, a) + d.slice(a + 2);
  }
  return null;
}

function nacionalValido(n: string): boolean {
  if (!/^\d{10}$/.test(n)) return false;
  // Áreas: 11 (AMBA) o 2xx/3xx/…; nunca empiezan con 0 y el único que empieza con 1 es el 11.
  return n[0] !== "0" && (n[0] !== "1" || n[1] === "1");
}

export function normalizarTelefonoAR(entrada: string): ResultadoTelefono {
  try {
    if (typeof entrada !== "string" || entrada.length > 40) return INVALIDO;
    const t = entrada.trim();
    if (!/^\+?[\d\s\-().]+$/.test(t)) return INVALIDO;
    const conMas = t.startsWith("+");
    let d = t.replace(/\D/g, "");

    let nacional: string | null = null;
    if (d.startsWith("54") && (conMas || d.length >= 12)) {
      const resto = d.slice(2);
      if (resto.length === 11 && resto.startsWith("9")) nacional = resto.slice(1);
      else if (resto.length === 10) nacional = resto;
    } else if (!conMas) {
      if (d.startsWith("0")) d = d.slice(1);
      if (d.length === 10) nacional = d;
      else if (d.length === 12) nacional = sinQuince(d);
    }
    if (nacional === null || !nacionalValido(nacional)) return INVALIDO;
    return { ok: true, e164: `+549${nacional}` };
  } catch {
    return INVALIDO;
  }
}
