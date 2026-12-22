import { z } from "zod";
import { ErrorWhatsApp, type EstadoEnvio, type EventoWhatsApp } from "./tipos.js";

// Forma del webhook de WhatsApp Cloud API:
// https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/components
// https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples
// La firma (X-Hub-Signature-256) se verifica en @turnia/core, no acá.

const Sobre = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(z.unknown()),
});

// Un `entry` mal formado se saltea; no tira el lote entero.
const Entrada = z.object({ changes: z.array(z.unknown()).default([]) }).passthrough();

const Cambio = z.object({
  field: z.string(),
  value: z
    .object({
      metadata: z.object({ phone_number_id: z.string().min(1) }).passthrough(),
      contacts: z
        .array(
          z
            .object({
              wa_id: z.string().optional(),
              profile: z.object({ name: z.string().optional() }).passthrough().optional(),
            })
            .passthrough(),
        )
        .optional(),
      messages: z.array(z.unknown()).optional(),
      statuses: z.array(z.unknown()).optional(),
    })
    .passthrough(),
});

const Mensaje = z
  .object({
    from: z.string().min(1),
    id: z.string().min(1),
    timestamp: z.string().regex(/^\d+$/),
    type: z.string(),
    text: z.object({ body: z.string() }).passthrough().optional(),
    audio: z
      .object({ id: z.string().min(1), mime_type: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const Estado = z
  .object({
    id: z.string().min(1),
    status: z.string(),
    timestamp: z.string().regex(/^\d+$/).optional(),
    errors: z
      .array(z.object({ code: z.number(), title: z.string().optional() }).passthrough())
      .optional(),
  })
  .passthrough();

const ESTADOS: Record<string, EstadoEnvio> = {
  sent: "enviado",
  delivered: "entregado",
  read: "leido",
  failed: "fallido",
};

const aFecha = (s: string) => new Date(Number(s) * 1000);

/**
 * Normaliza el body de un webhook de Meta. Lanza `respuesta_invalida` si el sobre no tiene
 * la forma de WhatsApp; los cambios, mensajes o estados individuales desconocidos o mal
 * formados se ignoran, incluidos los `entry` enteros (nunca rompen el resto del lote). Tipos de mensaje que no son
 * texto/audio se devuelven como `tipoMensaje: "otros"` sin contenido.
 */
export function parsearWebhook(body: unknown): EventoWhatsApp[] {
  const sobre = Sobre.safeParse(body);
  if (!sobre.success) {
    throw new ErrorWhatsApp(
      "respuesta_invalida",
      "El webhook de WhatsApp no tiene la forma esperada",
    );
  }
  const eventos: EventoWhatsApp[] = [];
  for (const crudoEntry of sobre.data.entry) {
    const entry = Entrada.safeParse(crudoEntry);
    if (!entry.success) continue;
    for (const crudo of entry.data.changes) {
      const cambio = Cambio.safeParse(crudo);
      if (!cambio.success || cambio.data.field !== "messages") continue;
      const v = cambio.data.value;
      const phoneNumberId = v.metadata.phone_number_id;
      const perfiles = new Map<string, string>();
      for (const c of v.contacts ?? []) {
        if (c.wa_id && c.profile?.name) perfiles.set(c.wa_id, c.profile.name);
      }
      for (const m of v.messages ?? []) {
        const msg = Mensaje.safeParse(m);
        if (!msg.success) continue;
        const d = msg.data;
        const nombrePerfil = perfiles.get(d.from);
        const base = {
          tipo: "mensaje" as const,
          de: d.from,
          waMessageId: d.id,
          timestamp: aFecha(d.timestamp),
          phoneNumberId,
          ...(nombrePerfil ? { nombrePerfil } : {}),
        };
        if (d.type === "text" && d.text) {
          eventos.push({ ...base, tipoMensaje: "texto", texto: d.text.body });
        } else if (d.type === "audio" && d.audio) {
          eventos.push({
            ...base,
            tipoMensaje: "audio",
            mediaId: d.audio.id,
            ...(d.audio.mime_type ? { mime: d.audio.mime_type } : {}),
          });
        } else {
          eventos.push({ ...base, tipoMensaje: "otros" });
        }
      }
      for (const s of v.statuses ?? []) {
        const st = Estado.safeParse(s);
        if (!st.success) continue;
        const estado = ESTADOS[st.data.status];
        if (!estado) continue;
        const e0 = st.data.errors?.[0];
        eventos.push({
          tipo: "estado",
          waMessageId: st.data.id,
          estado,
          phoneNumberId,
          ...(st.data.timestamp ? { timestamp: aFecha(st.data.timestamp) } : {}),
          ...(e0 ? { error: { codigo: e0.code, titulo: e0.title ?? "" } } : {}),
        });
      }
    }
  }
  return eventos;
}
