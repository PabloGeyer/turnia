/**
 * Límites del chat con el Asistente. Los valores replican los de `@turnia/ai`
 * (`MAX_MENSAJES`, `MAX_CARACTERES_MENSAJE`); este módulo no importa ese paquete
 * para poder usarse en el navegador sin arrastrar el SDK de IA (un test los compara).
 */
export const MAX_MENSAJES = 60;
export const MAX_CARACTERES = 4000;
/** Tope del JSON de una propuesta que vuelve del navegador (entrada no confiable). */
export const MAX_BYTES_PROPUESTA = 200_000;
/** Tope del cuerpo de una conversación: 60 mensajes de 4000 caracteres, con margen para el JSON. */
export const MAX_BYTES_CONVERSACION = MAX_MENSAJES * (MAX_CARACTERES * 4 + 64);

export interface MensajeChat {
  rol: "usuario" | "asistente";
  texto: string;
}

const MSG_FORMA = "La conversación es inválida.";

/** `null` si la conversación se puede enviar; si no, el motivo en español. */
export function validarConversacion(mensajes: unknown): string | null {
  if (!Array.isArray(mensajes)) return MSG_FORMA;
  if (mensajes.length === 0) return "La conversación está vacía.";
  if (mensajes.length > MAX_MENSAJES) {
    return `La conversación supera los ${MAX_MENSAJES} mensajes. Empezá una nueva.`;
  }
  for (const m of mensajes as unknown[]) {
    if (typeof m !== "object" || m === null || Array.isArray(m)) return MSG_FORMA;
    const claves = Object.keys(m);
    const { rol, texto } = m as Record<string, unknown>;
    if (
      claves.length !== 2 ||
      (rol !== "usuario" && rol !== "asistente") ||
      typeof texto !== "string"
    ) {
      return MSG_FORMA;
    }
    if (texto.length > MAX_CARACTERES) {
      return `Cada mensaje puede tener hasta ${MAX_CARACTERES} caracteres.`;
    }
    if (rol === "usuario" && texto.trim() === "") return "El mensaje está vacío.";
  }
  if ((mensajes[mensajes.length - 1] as MensajeChat).rol !== "usuario") {
    return "El último mensaje tiene que ser tuyo.";
  }
  return null;
}

/** `null` si la propuesta entra en el tope de tamaño; si no, el motivo. */
export function validarPropuestaTamano(propuesta: unknown): string | null {
  let json: string | undefined;
  try {
    json = JSON.stringify(propuesta);
  } catch {
    return "La propuesta es inválida.";
  }
  if (json === undefined) return "La propuesta es inválida.";
  return json.length > MAX_BYTES_PROPUESTA ? "La propuesta es demasiado grande." : null;
}
