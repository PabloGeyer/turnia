import { crearProveedoresDesdeEnv } from "@turnia/ai";
import { manejarAudio } from "../../../../server/asistente/audio";
import { contextoDeLaPeticion } from "../../../../server/asistente/contexto";
import { origenesPermitidos } from "../../../../server/asistente/origen";
import { limitadorDesdeEnv } from "../../../../server/asistente/rate-limit";

export const dynamic = "force-dynamic";

/** Transcribe un audio del chat (S8). Ver `server/asistente/audio.ts`. */
export async function POST(request: Request): Promise<Response> {
  return manejarAudio(request, {
    origenes: origenesPermitidos(process.env),
    contexto: contextoDeLaPeticion,
    limitador: limitadorDesdeEnv(),
    stt: () => crearProveedoresDesdeEnv().stt,
  });
}
