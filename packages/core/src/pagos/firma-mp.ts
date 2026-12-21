import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verificación de `x-signature` de Mercado Pago (S3). Esquema documentado en
 * https://www.mercadopago.com.ar/developers/es/docs/your-integrations/notifications/webhooks
 *  - Header: `x-signature: ts=<ts>,v1=<hex>`.
 *  - Manifest: `id:<data.id>;request-id:<x-request-id>;ts:<ts>;` (data.id en minúsculas
 *    si es alfanumérico; se omiten las partes ausentes).
 *  - v1 = HMAC-SHA256 hex del manifest con el secreto del webhook.
 * Además se rechaza un `ts` fuera de tolerancia (anti-replay). Nunca lanza.
 */

export type MotivoFirmaMP =
  | "header_ausente"
  | "header_malformado"
  | "secreto_ausente"
  | "firma_invalida"
  | "ts_fuera_de_tolerancia";

export type ResultadoFirmaMP = { ok: true; ts: number } | { ok: false; motivo: MotivoFirmaMP };

export const TOLERANCIA_FIRMA_SEG_POR_DEFECTO = 300;

export function verificarFirmaMP(input: {
  xSignature: string | null | undefined;
  xRequestId: string | null | undefined;
  dataId: string | null | undefined;
  secreto: string;
  /** Ahora en ms epoch. */
  ahora: number;
  toleranciaSeg?: number;
}): ResultadoFirmaMP {
  const {
    xSignature,
    xRequestId,
    dataId,
    secreto,
    ahora,
    toleranciaSeg = TOLERANCIA_FIRMA_SEG_POR_DEFECTO,
  } = input;
  try {
    if (typeof xSignature !== "string" || xSignature.trim() === "") {
      return { ok: false, motivo: "header_ausente" };
    }
    if (typeof secreto !== "string" || secreto === "")
      return { ok: false, motivo: "secreto_ausente" };

    let tsRaw: string | undefined;
    let v1: string | undefined;
    for (const parte of xSignature.split(",")) {
      const i = parte.indexOf("=");
      if (i < 0) continue;
      const k = parte.slice(0, i).trim();
      const v = parte.slice(i + 1).trim();
      if (k === "ts" && tsRaw === undefined) tsRaw = v;
      else if (k === "v1" && v1 === undefined) v1 = v;
    }
    if (!tsRaw || !/^\d{1,16}$/.test(tsRaw) || !v1)
      return { ok: false, motivo: "header_malformado" };

    const partes: string[] = [];
    if (typeof dataId === "string" && dataId !== "") {
      partes.push(`id:${/^[a-zA-Z0-9]+$/.test(dataId) ? dataId.toLowerCase() : dataId};`);
    }
    if (typeof xRequestId === "string" && xRequestId !== "")
      partes.push(`request-id:${xRequestId};`);
    partes.push(`ts:${tsRaw};`);

    const esperado = createHmac("sha256", secreto).update(partes.join("")).digest();
    const recibido = /^[0-9a-fA-F]{64}$/.test(v1) ? Buffer.from(v1, "hex") : null;
    if (!recibido || !timingSafeEqual(esperado, recibido))
      return { ok: false, motivo: "firma_invalida" };

    // MP envía ts en ms; si viniera en segundos (< 1e11) se normaliza.
    const n = Number(tsRaw);
    const tsMs = n < 1e11 ? n * 1000 : n;
    if (!Number.isFinite(ahora) || Math.abs(ahora - tsMs) > toleranciaSeg * 1000) {
      return { ok: false, motivo: "ts_fuera_de_tolerancia" };
    }
    return { ok: true, ts: tsMs };
  } catch {
    return { ok: false, motivo: "firma_invalida" };
  }
}
