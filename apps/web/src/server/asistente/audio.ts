import type { ProveedorSTT } from "@turnia/ai";
import { MAX_BYTES_AUDIO, mimeBase, tipoAudioPermitido } from "../../lib/asistente/audio";
import { MAX_CARACTERES } from "../../lib/asistente/limites";
import { leerCuerpoLimitado } from "./cuerpo";
import { type DepsHttp, json, verificarPeticion } from "./manejador";

export interface DepsAudio extends DepsHttp {
  stt(): ProveedorSTT;
}

/**
 * `POST /api/asistente/audio`: transcribe un audio y devuelve `{ texto }` para que el comerciante lo
 * revise; no envía nada al asistente. Misma puerta que el chat (origen, sesión, cupo). El audio y la
 * transcripción nunca se loguean, y los errores del proveedor no salen del servidor.
 */
export async function manejarAudio(request: Request, deps: DepsAudio): Promise<Response> {
  const previa = await verificarPeticion(request, deps);
  if (!previa.ok) return previa.respuesta;

  const contentType = request.headers.get("content-type");
  if (!tipoAudioPermitido(contentType)) {
    return json(415, "Formato de audio no soportado. Probá grabar de nuevo desde el navegador.");
  }
  const cuerpo = await leerCuerpoLimitado(request, MAX_BYTES_AUDIO);
  if (!cuerpo.ok) return json(413, "El audio es demasiado grande. Grabá uno más corto.");
  if (cuerpo.bytes.byteLength === 0) return json(400, "El audio está vacío.");

  let texto: string;
  try {
    texto = (await deps.stt().transcribir(cuerpo.bytes, mimeBase(contentType))).trim();
  } catch (error) {
    // Solo el tipo de error: el mensaje puede traer datos del proveedor.
    console.error(
      "asistente: falló la transcripción",
      error instanceof Error ? error.name : "error",
    );
    return json(502, "No pudimos transcribir el audio. Probá de nuevo o escribí el mensaje.");
  }
  if (texto === "") {
    return json(
      422,
      "No pudimos entender el audio. Probá de nuevo hablando más cerca del micrófono.",
    );
  }
  return Response.json(
    { texto: texto.slice(0, MAX_CARACTERES) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
