import { CifradoError, claveDesdeEnv } from "@turnia/core";

/** Clave de tokens inválida o ausente: nunca se cae a una clave de desarrollo en producción. */
export class ClavePagosError extends Error {
  override readonly name = "ClavePagosError";
}

/**
 * Clave FIJA y PÚBLICA solo para desarrollo/tests (no es un secreto): se usa únicamente cuando
 * `NODE_ENV !== "production"` y no hay `PAGOS_TOKENS_KEY`.
 */
const CLAVE_DESARROLLO = Buffer.alloc(32, "turnia-dev-key-no-es-secreta!!").toString("base64");

/**
 * `PAGOS_TOKENS_KEY` (32 bytes en base64). En producción es obligatoria: si falta o es inválida
 * se lanza `ClavePagosError` (falla cerrado). Una clave presente pero mal formada falla en
 * cualquier entorno.
 */
export function claveTokensDesdeEnv(
  env: Record<string, string | undefined> = process.env,
): Uint8Array {
  const valor = env.PAGOS_TOKENS_KEY?.trim();
  if (!valor) {
    if (env.NODE_ENV === "production") {
      throw new ClavePagosError(
        "Falta PAGOS_TOKENS_KEY: es obligatoria en producción para cifrar los tokens de Mercado Pago (`openssl rand -base64 32`).",
      );
    }
    return claveDesdeEnv(CLAVE_DESARROLLO);
  }
  try {
    return claveDesdeEnv(valor);
  } catch (error) {
    if (error instanceof CifradoError) throw new ClavePagosError(error.message);
    throw error;
  }
}
