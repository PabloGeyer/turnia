import { crearProveedoresDesdeEnv } from "@turnia/ai";
import { leerConfig } from "@turnia/db";
import { contextoDeLaPeticion } from "../../../server/asistente/contexto";
import { manejarTurno } from "../../../server/asistente/manejador";
import { origenesPermitidos } from "../../../server/asistente/origen";
import { limitadorDesdeEnv } from "../../../server/asistente/rate-limit";
import { getAppDb } from "../../../server/db";

export const dynamic = "force-dynamic";

/** Un turno del Asistente en streaming. Solo el negocio activo de la sesión; nunca un id del cliente. */
export async function POST(request: Request): Promise<Response> {
  return manejarTurno(request, {
    origenes: origenesPermitidos(process.env),
    contexto: contextoDeLaPeticion,
    limitador: limitadorDesdeEnv(),
    leerConfig: (ctx) => leerConfig(getAppDb(), ctx),
    llm: () => crearProveedoresDesdeEnv().llm,
  });
}
