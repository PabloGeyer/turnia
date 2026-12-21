import { PagosError } from "./estados.js";

/**
 * Clave estable para la unicidad de `webhook_evento` (S3). Cada parte se escapa con
 * `encodeURIComponent` para que `:` dentro de una parte no genere colisiones.
 */
export function claveIdempotencia(proveedor: string, tipo: string, id: string): string {
  const partes = [proveedor, tipo, id];
  for (const p of partes) {
    if (typeof p !== "string" || p.trim() === "") {
      throw new PagosError("claveIdempotencia: proveedor, tipo e id no pueden estar vacíos");
    }
  }
  return partes.map(encodeURIComponent).join(":");
}
