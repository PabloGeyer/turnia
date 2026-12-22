import { CifradoError, claveDesdeEnv } from "@turnia/core";

/** Clave de tokens de WhatsApp inválida o ausente: nunca se cae a una clave de desarrollo en producción. */
export class ClaveWhatsAppError extends Error {
  override readonly name = "ClaveWhatsAppError";
}

/**
 * Clave FIJA y PÚBLICA solo para desarrollo/tests (no es un secreto, y distinta de la de Mercado
 * Pago): se usa únicamente cuando `NODE_ENV !== "production"` y no hay `WHATSAPP_TOKENS_KEY`.
 */
const CLAVE_DESARROLLO = Buffer.alloc(32, "turnia-dev-wa-key-no-es-secreta").toString("base64");

/**
 * `WHATSAPP_TOKENS_KEY` (32 bytes en base64, `openssl rand -base64 32`). Es una clave PROPIA:
 * `PAGOS_TOKENS_KEY` no se reutiliza (filtrar una no debe exponer la otra integración). En
 * producción es obligatoria: si falta o es inválida se lanza `ClaveWhatsAppError` (falla cerrado).
 * Una clave presente pero mal formada falla en cualquier entorno.
 */
export function claveWhatsAppDesdeEnv(
  env: Record<string, string | undefined> = process.env,
): Uint8Array {
  const valor = env.WHATSAPP_TOKENS_KEY?.trim();
  if (!valor) {
    if (env.NODE_ENV === "production") {
      throw new ClaveWhatsAppError(
        "Falta WHATSAPP_TOKENS_KEY: es obligatoria en producción para cifrar los tokens de WhatsApp (`openssl rand -base64 32`).",
      );
    }
    return claveDesdeEnv(CLAVE_DESARROLLO);
  }
  try {
    return claveDesdeEnv(valor);
  } catch (error) {
    if (error instanceof CifradoError) throw new ClaveWhatsAppError(error.message);
    throw error;
  }
}
