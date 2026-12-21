import { contextoDeLaPeticion } from "../../../../../server/asistente/contexto";
import { getAppDb } from "../../../../../server/db";
import { manejarCallback } from "../../../../../server/pagos/callback";
import { claveTokensDesdeEnv } from "../../../../../server/pagos/clave";
import { redirectUriDesdeEnv } from "../../../../../server/pagos/conectar";
import { conectarCuenta } from "../../../../../server/pagos/cuenta";
import { proveedorPagos } from "../../../../../server/pagos/proveedor";
import { usadosDelProceso } from "../../../../../server/pagos/runtime";

export const dynamic = "force-dynamic";

/** Vuelta del OAuth de Mercado Pago. Todo el criterio vive en `manejarCallback`. */
export async function GET(request: Request): Promise<Response> {
  return manejarCallback(request, {
    contexto: contextoDeLaPeticion,
    proveedor: proveedorPagos().proveedor,
    redirectUri: redirectUriDesdeEnv(process.env),
    clave: () => claveTokensDesdeEnv(process.env),
    usados: usadosDelProceso,
    ahora: () => new Date(),
    guardar: (ctx, cuenta) => conectarCuenta(getAppDb(), ctx, cuenta),
  });
}
