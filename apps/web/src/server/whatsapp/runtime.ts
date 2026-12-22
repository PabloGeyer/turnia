import {
  crearProveedorWhatsAppDesdeEnv,
  GRAPH_VERSION_POR_DEFECTO,
  type ProveedorWhatsAppConfigurado,
  type ProveedorWhatsAppFalso,
} from "@turnia/whatsapp";
import { crearRegistroUsados } from "../pagos/estado-oauth";

let cacheado: ProveedorWhatsAppConfigurado | undefined;

/** Proveedor del proceso (el falso guarda estado en memoria, así que es uno solo). */
export function proveedorWhatsApp(): ProveedorWhatsAppConfigurado {
  cacheado ??= crearProveedorWhatsAppDesdeEnv(process.env);
  return cacheado;
}

/** Un registro por proceso: los states consumidos no se pueden reutilizar mientras vivan. */
export const usadosSignupDelProceso = crearRegistroUsados();

/** Lo que el navegador necesita del SDK de Meta (nada secreto: el App ID es público). */
export interface ConfigSdk {
  appId: string;
  configId: string;
  graphVersion: string;
}

/**
 * `WA_APP_ID` + `WA_EMBEDDED_SIGNUP_CONFIG_ID` (el id de la configuración de Embedded Signup que se
 * crea en el panel de Meta) + versión de Graph. `null` si falta algo: conectar falla cerrado.
 */
export function configSdkDesdeEnv(env: Record<string, string | undefined>): ConfigSdk | null {
  const appId = env.WA_APP_ID?.trim();
  const configId = env.WA_EMBEDDED_SIGNUP_CONFIG_ID?.trim();
  if (!appId || !configId || !/^[0-9]{1,32}$/.test(appId) || !/^[0-9]{1,32}$/.test(configId)) {
    return null;
  }
  const v = env.WA_GRAPH_VERSION?.trim();
  return {
    appId,
    configId,
    graphVersion: v && /^v\d{1,3}\.\d{1,2}$/.test(v) ? v : GRAPH_VERSION_POR_DEFECTO,
  };
}

/** Número y WABA de prueba por negocio (ids numéricos como los de Meta), para el modo simulado. */
export function idsFalsosDe(negocioId: string): { wabaId: string; phoneNumberId: string } {
  const hex = negocioId.replace(/-/g, "");
  const dec = (h: string) => BigInt(`0x${h}`).toString();
  return { wabaId: dec(hex.slice(12, 24)), phoneNumberId: dec(hex.slice(0, 12)) };
}

/** Deja listo el número simulado del negocio (solo en modo falso; nunca toca un proveedor real). */
export function prepararNumeroFalso(
  conf: ProveedorWhatsAppConfigurado,
  negocioId: string,
): { wabaId: string; phoneNumberId: string } | null {
  if (conf.modo !== "falso") return null;
  const ids = idsFalsosDe(negocioId);
  (conf.proveedor as ProveedorWhatsAppFalso).definirNumeros([
    {
      id: ids.phoneNumberId,
      numeroVisible: "+54 9 11 5555-0000",
      nombreVerificado: "Negocio de prueba",
      calidad: "GREEN",
    },
  ]);
  return ids;
}
