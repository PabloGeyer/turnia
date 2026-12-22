import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verificación de `X-Hub-Signature-256` de los webhooks de Meta (WhatsApp) (S4). Esquema:
 * https://developers.facebook.com/docs/graph-api/webhooks/getting-started#validate-payloads
 *  - Header: `X-Hub-Signature-256: sha256=<hex>`.
 *  - HMAC-SHA256 en hex sobre los BYTES CRUDOS del cuerpo (nunca sobre el JSON re-serializado),
 *    con el secreto de la app de Meta como clave.
 * Comparación en tiempo constante. Nunca lanza con entrada del atacante.
 */

export type MotivoFirmaMeta =
  | "header_ausente"
  | "header_malformado"
  | "secreto_ausente"
  | "firma_invalida";

export type ResultadoFirmaMeta = { ok: true } | { ok: false; motivo: MotivoFirmaMeta };

export function verificarFirmaMeta(input: {
  firmaHeader: string | null | undefined;
  cuerpoCrudo: Uint8Array | string;
  secretoApp: string;
}): ResultadoFirmaMeta {
  try {
    const { firmaHeader, cuerpoCrudo, secretoApp } = input;
    if (typeof firmaHeader !== "string" || firmaHeader.trim() === "") {
      return { ok: false, motivo: "header_ausente" };
    }
    if (typeof secretoApp !== "string" || secretoApp === "") {
      return { ok: false, motivo: "secreto_ausente" };
    }
    const m = /^sha256=([0-9a-fA-F]{64})$/.exec(firmaHeader);
    if (!m) return { ok: false, motivo: "header_malformado" };
    if (typeof cuerpoCrudo !== "string" && !(cuerpoCrudo instanceof Uint8Array)) {
      return { ok: false, motivo: "firma_invalida" };
    }
    const esperado = createHmac("sha256", secretoApp).update(cuerpoCrudo).digest();
    const recibido = Buffer.from(m[1] as string, "hex");
    return timingSafeEqual(esperado, recibido)
      ? { ok: true }
      : { ok: false, motivo: "firma_invalida" };
  } catch {
    return { ok: false, motivo: "firma_invalida" };
  }
}
