import { contextoDeLaPeticion } from "../../../../server/asistente/contexto";
import { origenesPermitidos } from "../../../../server/asistente/origen";
import { getAppDb } from "../../../../server/db";
import { claveWhatsAppDesdeEnv } from "../../../../server/whatsapp/clave";
import { conectarWaCuenta } from "../../../../server/whatsapp/cuenta";
import { proveedorWhatsApp, usadosSignupDelProceso } from "../../../../server/whatsapp/runtime";
import { manejarSignup } from "../../../../server/whatsapp/signup";

export const dynamic = "force-dynamic";

/** Cierre del Embedded Signup. Todo el criterio vive en `manejarSignup`. */
export async function POST(request: Request): Promise<Response> {
  return manejarSignup(request, {
    origenes: origenesPermitidos(process.env),
    contexto: contextoDeLaPeticion,
    proveedor: proveedorWhatsApp().proveedor,
    clave: () => claveWhatsAppDesdeEnv(process.env),
    usados: usadosSignupDelProceso,
    ahora: () => new Date(),
    guardar: (ctx, cuenta) => conectarWaCuenta(getAppDb(), ctx, cuenta),
  });
}
