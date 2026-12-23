/*
 * Respuestas a botones de WhatsApp (Fase 6 · S8). `@turnia/whatsapp` (`parsearWebhook`) todavía no entiende estos mensajes: los
 * devuelve como `tipoMensaje: "otros"` sin contenido. Hasta que lo haga, el worker lee del cuerpo ya verificado (firma incluida) lo único
 * que necesita: el `wamid` del mensaje, el payload del botón y su texto. Dos formas de Cloud API:
 *  - `type: "button"`: el cliente tocó un botón de respuesta rápida de una PLANTILLA → `button: { payload, text }` (lo que manda el recordatorio);
 *  - `type: "interactive"` con `button_reply: { id, title }`: un botón de un mensaje interactivo (dentro de la ventana de 24 h).
 */

export interface RespuestaBoton {
  /** El payload que se puso al mandar la plantilla (`rec:c:<turnoId>`, `rec:x:<turnoId>`). No es una credencial. */
  payload: string;
  /** El texto del botón, tal como lo tocó el cliente. */
  texto: string;
}

const esObjeto = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const texto = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : null;

/** `wamid` → respuesta de botón de cada mensaje del cuerpo que sea una. Nunca lanza: lo que no calza se ignora. */
export function extraerRespuestasBoton(cuerpo: unknown): Map<string, RespuestaBoton> {
  const salida = new Map<string, RespuestaBoton>();
  if (!esObjeto(cuerpo) || !Array.isArray(cuerpo.entry)) return salida;
  for (const entry of cuerpo.entry) {
    if (!esObjeto(entry) || !Array.isArray(entry.changes)) continue;
    for (const cambio of entry.changes) {
      if (!esObjeto(cambio) || !esObjeto(cambio.value) || !Array.isArray(cambio.value.messages)) {
        continue;
      }
      for (const m of cambio.value.messages) {
        if (!esObjeto(m)) continue;
        const id = texto(m.id, 256);
        if (!id) continue;
        if (m.type === "button" && esObjeto(m.button)) {
          const payload = texto(m.button.payload, 256);
          if (payload) salida.set(id, { payload, texto: texto(m.button.text, 200) ?? "" });
        } else if (
          m.type === "interactive" &&
          esObjeto(m.interactive) &&
          m.interactive.type === "button_reply" &&
          esObjeto(m.interactive.button_reply)
        ) {
          const payload = texto(m.interactive.button_reply.id, 256);
          if (payload) {
            salida.set(id, { payload, texto: texto(m.interactive.button_reply.title, 200) ?? "" });
          }
        }
      }
    }
  }
  return salida;
}
