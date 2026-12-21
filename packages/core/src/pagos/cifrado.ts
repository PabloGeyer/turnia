import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Cifrado de tokens (S3) con AES-256-GCM. Formato: `v1:<iv>:<tag>:<ciphertext>`,
 * cada parte en base64url; IV aleatorio de 12 bytes y tag de 16.
 */

export type CodigoCifrado =
  | "clave_invalida"
  | "formato_invalido"
  | "version_desconocida"
  | "descifrado_fallido";

export class CifradoError extends Error {
  readonly codigo: CodigoCifrado;
  constructor(codigo: CodigoCifrado, message: string) {
    super(message);
    this.name = "CifradoError";
    this.codigo = codigo;
  }
}

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const CLAVE_BYTES = 32;
const B64URL = /^[A-Za-z0-9_-]*$/;

/** Parsea una clave de 32 bytes en base64 (p. ej. `PAGOS_TOKENS_KEY`). */
export function claveDesdeEnv(valor: string | undefined | null): Uint8Array {
  const msg =
    "PAGOS_TOKENS_KEY debe ser una clave de 32 bytes en base64 (p. ej. `openssl rand -base64 32`)";
  if (typeof valor !== "string" || valor.trim() === "")
    throw new CifradoError("clave_invalida", msg);
  const limpio = valor.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(limpio)) throw new CifradoError("clave_invalida", msg);
  const buf = Buffer.from(limpio, "base64");
  if (buf.length !== CLAVE_BYTES) throw new CifradoError("clave_invalida", msg);
  return new Uint8Array(buf);
}

function verificarClave(clave: Uint8Array): void {
  if (!(clave instanceof Uint8Array) || clave.length !== CLAVE_BYTES) {
    throw new CifradoError("clave_invalida", "La clave debe tener exactamente 32 bytes");
  }
}

export function cifrarToken(texto: string, clave: Uint8Array): string {
  verificarClave(clave);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", clave, iv, { authTagLength: TAG_BYTES });
  const ct = Buffer.concat([cipher.update(texto, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ct.toString("base64url"),
  ].join(":");
}

export function descifrarToken(cifrado: string, clave: Uint8Array): string {
  verificarClave(clave);
  const partes = typeof cifrado === "string" ? cifrado.split(":") : [];
  if (partes.length !== 4)
    throw new CifradoError("formato_invalido", "Token cifrado con formato inválido");
  const [version, ivS, tagS, ctS] = partes as [string, string, string, string];
  if (version !== VERSION) {
    throw new CifradoError(
      "version_desconocida",
      `Versión de cifrado desconocida: ${version.slice(0, 16)}`,
    );
  }
  if (![ivS, tagS, ctS].every((p) => B64URL.test(p))) {
    throw new CifradoError("formato_invalido", "Token cifrado con formato inválido");
  }
  const iv = Buffer.from(ivS, "base64url");
  const tag = Buffer.from(tagS, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new CifradoError("formato_invalido", "Token cifrado con formato inválido");
  }
  try {
    const d = createDecipheriv("aes-256-gcm", clave, iv, { authTagLength: TAG_BYTES });
    d.setAuthTag(tag);
    return Buffer.concat([d.update(Buffer.from(ctS, "base64url")), d.final()]).toString("utf8");
  } catch {
    throw new CifradoError(
      "descifrado_fallido",
      "No se pudo descifrar el token (clave incorrecta o datos alterados)",
    );
  }
}
