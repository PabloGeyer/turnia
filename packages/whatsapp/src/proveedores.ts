import { crearWhatsAppCloudApi, GRAPH_VERSION_POR_DEFECTO } from "./cloudapi.js";
import { crearProveedorWhatsAppFalso } from "./falso.js";
import type { ProveedorWhatsApp } from "./tipos.js";

export interface ProveedorWhatsAppConfigurado {
  proveedor: ProveedorWhatsApp;
  modo: "real" | "falso";
  /** Avisos en español para mostrar o loguear (nunca incluyen claves). */
  advertencias: string[];
}

/** Real solo si existen WA_APP_ID y WA_APP_SECRET; si no, el falso y lo dice (S10). */
export function crearProveedorWhatsAppDesdeEnv(
  env: Record<string, string | undefined> = process.env,
  opciones: { fetch?: typeof globalThis.fetch } = {},
): ProveedorWhatsAppConfigurado {
  const appId = env.WA_APP_ID?.trim();
  const appSecret = env.WA_APP_SECRET?.trim();
  if (appId && appSecret) {
    const advertencias: string[] = [];
    let graphVersion = GRAPH_VERSION_POR_DEFECTO;
    const v = env.WA_GRAPH_VERSION?.trim();
    if (v) {
      if (/^v\d{1,3}\.\d{1,2}$/.test(v)) graphVersion = v;
      else
        advertencias.push(
          `WA_GRAPH_VERSION con formato inválido: se usa ${GRAPH_VERSION_POR_DEFECTO}.`,
        );
    }
    return {
      proveedor: crearWhatsAppCloudApi({
        appId,
        appSecret,
        graphVersion,
        ...(opciones.fetch ? { fetch: opciones.fetch } : {}),
      }),
      modo: "real",
      advertencias,
    };
  }
  return {
    proveedor: crearProveedorWhatsAppFalso(),
    modo: "falso",
    advertencias: [
      "WA_APP_ID y WA_APP_SECRET no están configuradas: se usa WhatsApp simulado (modo de prueba, no se envía nada).",
    ],
  };
}
