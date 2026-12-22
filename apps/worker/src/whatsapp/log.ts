export type LogBot = (evento: string, datos?: Record<string, unknown>) => void;

/**
 * Una línea JSON por evento. Quien llama pasa solo ids y códigos cortos: nunca texto de mensajes, transcripciones,
 * audios, teléfonos, nombres ni tokens.
 */
export const logBot: LogBot = (evento, datos = {}) => {
  console.log(JSON.stringify({ evento, ...datos }));
};
