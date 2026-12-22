import type { MensajeVista } from "@turnia/db";

const hora = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

const AUTOR: Record<MensajeVista["autor"], string> = {
  cliente: "Cliente",
  bot: "Bot",
  sistema: "Aviso automático",
  persona: "Vos o tu equipo",
};

const ENVIO: Record<string, string> = {
  pendiente: "Enviando…",
  enviado: "Enviado",
  entregado: "Entregado",
  leido: "Leído",
  fallido: "No se pudo enviar",
  cancelado: "Cancelado",
};

function cuerpo(m: Pick<MensajeVista, "tipo" | "contenido">): string {
  if (m.contenido !== null && m.contenido !== "") return m.contenido;
  if (m.tipo === "audio") return "🎤 Audio (sin transcripción)";
  if (m.tipo === "imagen") return "🖼️ Imagen";
  if (m.tipo === "plantilla") return "Plantilla de WhatsApp";
  return "(sin contenido)";
}

/**
 * Un mensaje de la conversación. El contenido del cliente es DATO NO CONFIABLE: se renderiza solo
 * como texto de React (escapado), con `pre-wrap` para respetar los saltos de línea; nunca como HTML.
 */
export function BurbujaMensaje({ mensaje }: { mensaje: MensajeVista }) {
  const estado = mensaje.estadoEnvio ? (ENVIO[mensaje.estadoEnvio] ?? "") : "";
  return (
    <li>
      <p>
        <strong>{AUTOR[mensaje.autor]}</strong> · <time>{hora.format(mensaje.creadoAt)}</time>
        {estado ? ` · ${estado}` : ""}
      </p>
      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{cuerpo(mensaje)}</p>
    </li>
  );
}
