import { crearProveedorPagosFalso } from "./falso.js";
import { crearMercadoPago } from "./mercadopago.js";
import type { ProveedorPagos } from "./tipos.js";

export interface ProveedorPagosConfigurado {
  proveedor: ProveedorPagos;
  modo: "real" | "falso";
  /** Avisos en español para mostrar o loguear (nunca incluyen claves). */
  advertencias: string[];
}

/** Real solo si existen MP_CLIENT_ID y MP_CLIENT_SECRET; si no, el falso y lo dice (S10). */
export function crearProveedorPagosDesdeEnv(
  env: Record<string, string | undefined> = process.env,
  opciones: { fetch?: typeof globalThis.fetch } = {},
): ProveedorPagosConfigurado {
  const clientId = env.MP_CLIENT_ID?.trim();
  const clientSecret = env.MP_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) {
    return {
      proveedor: crearMercadoPago({
        clientId,
        clientSecret,
        ...(opciones.fetch ? { fetch: opciones.fetch } : {}),
      }),
      modo: "real",
      advertencias: [],
    };
  }
  return {
    proveedor: crearProveedorPagosFalso(),
    modo: "falso",
    advertencias: [
      "MP_CLIENT_ID y MP_CLIENT_SECRET no están configuradas: se usa Mercado Pago simulado (modo de prueba, no se cobra nada).",
    ],
  };
}
