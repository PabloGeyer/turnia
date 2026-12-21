import { ErrorProveedor, ocultarClave, type ProveedorSTT } from "./tipos.js";

export const GROQ_URL_TRANSCRIPCION = "https://api.groq.com/openai/v1/audio/transcriptions";
export const GROQ_MODELO = "whisper-large-v3-turbo";
/** Tope de Groq para archivos de audio. */
export const GROQ_MAX_BYTES = 25 * 1024 * 1024;

export interface OpcionesGroq {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  url?: string;
}

const EXTENSION_POR_MIME: Record<string, string> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/flac": "flac",
};

/** Whisper vía Groq (endpoint compatible con OpenAI), con `fetch` plano: sin SDK extra. */
export function crearGroqWhisper(opciones: OpcionesGroq): ProveedorSTT {
  const { apiKey } = opciones;
  const hacerFetch = opciones.fetch ?? globalThis.fetch;
  const url = opciones.url ?? GROQ_URL_TRANSCRIPCION;
  return {
    nombre: "groq-whisper",
    modo: "real",
    async transcribir(audio, mime) {
      const base = (mime.split(";")[0] ?? "").trim().toLowerCase();
      const ext = EXTENSION_POR_MIME[base];
      if (!ext) throw new ErrorProveedor("groq", `Formato de audio no soportado: ${base || "?"}`);
      if (audio.byteLength === 0) throw new ErrorProveedor("groq", "El audio está vacío");
      if (audio.byteLength > GROQ_MAX_BYTES) {
        throw new ErrorProveedor("groq", "El audio supera el máximo de 25 MB");
      }
      const form = new FormData();
      form.set(
        "file",
        new Blob([audio as Uint8Array<ArrayBuffer>], { type: base }),
        `audio.${ext}`,
      );
      form.set("model", GROQ_MODELO);
      form.set("language", "es");
      form.set("response_format", "json");
      form.set("temperature", "0");
      let res: Response;
      try {
        res = await hacerFetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
        });
      } catch (e) {
        const detalle = e instanceof Error ? e.message : "error de red";
        throw new ErrorProveedor("groq", ocultarClave(`Groq no respondió: ${detalle}`, apiKey));
      }
      if (!res.ok) {
        throw new ErrorProveedor("groq", `Groq falló (HTTP ${res.status})`, res.status);
      }
      const cuerpo = (await res.json().catch(() => null)) as { text?: unknown } | null;
      if (typeof cuerpo?.text !== "string") {
        throw new ErrorProveedor("groq", "Groq devolvió una respuesta inesperada");
      }
      return cuerpo.text.trim();
    },
  };
}
