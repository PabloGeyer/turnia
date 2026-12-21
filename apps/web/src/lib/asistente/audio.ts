/** Audio del chat (S8): límites y tipos permitidos. Sin dependencias: se usa en cliente y servidor. */
export const MAX_BYTES_AUDIO = 10 * 1024 * 1024;
export const MAX_SEGUNDOS_AUDIO = 120;

/** Formatos que graba un navegador (y que acepta el proveedor de transcripción). */
export const TIPOS_AUDIO_PERMITIDOS: readonly string[] = [
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/x-m4a",
  "audio/flac",
];

/** `"Audio/WebM; codecs=opus"` → `"audio/webm"`; vacío si no hay valor. */
export function mimeBase(contentType: string | null | undefined): string {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

export function tipoAudioPermitido(contentType: string | null | undefined): boolean {
  return TIPOS_AUDIO_PERMITIDOS.includes(mimeBase(contentType));
}

const PREFERIDOS = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];

/** Primer tipo de la lista que el navegador sabe grabar (`MediaRecorder.isTypeSupported`). */
export function elegirTipoGrabacion(soportado: (tipo: string) => boolean): string | undefined {
  return PREFERIDOS.find((t) => soportado(t));
}

/** 75 → "1:15". */
export function formatearSegundos(total: number): string {
  const s = Math.max(0, Math.floor(total));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Texto del banner de modo de prueba, o `null` si el modelo y la transcripción son reales. */
export function avisoModoPrueba(modos: {
  llm: "real" | "falso";
  stt: "real" | "falso";
}): string | null {
  const llm = modos.llm === "falso";
  const stt = modos.stt === "falso";
  if (llm && stt) {
    return "Modo de prueba: el asistente usa respuestas simuladas y la transcripción de audio es simulada";
  }
  if (llm) return "Modo de prueba: el asistente usa respuestas simuladas";
  if (stt) return "Modo de prueba: la transcripción de audio es simulada";
  return null;
}
