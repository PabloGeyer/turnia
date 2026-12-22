import {
  type ConversacionCodigo,
  type ConversacionDetalle,
  ConversacionError,
  type ConversacionResumen,
  devolverAlBot,
  listarConversaciones,
  obtenerConversacion,
  responderComoPersona,
  tomarConversacion,
} from "@turnia/db";
import type { PayloadEnviarMensajePersona } from "./cola";

/**
 * Bandeja del panel (S6): todo lo que hace el panel con las conversaciones pasa por acá. Recibe el
 * contexto (usuario + negocio) que sale de la SESIÓN del servidor, nunca de un formulario; la
 * base lo vuelve a exigir con RLS (otro negocio se ve como inexistente) y resuelve la carrera
 * bot/persona con su guard (`FOR UPDATE` / `FOR SHARE`).
 */
/** Mismo tope que la base (`mensaje_contenido_check`); `@turnia/db` no lo exporta. */
export const MENSAJE_CONTENIDO_MAX = 4096;

export type Db = Parameters<typeof listarConversaciones>[0];
export type Ctx = { usuarioId: string; negocioId: string };

export type CodigoBandeja = ConversacionCodigo | "sin_texto" | "texto_largo" | "id_invalido";

export type ResultadoBandeja<T = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; codigo: CodigoBandeja };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const esUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

export function listarBandeja(db: Db, ctx: Ctx): Promise<ConversacionResumen[]> {
  return listarConversaciones(db, ctx, { limite: 100 });
}

const MOTIVOS: Record<string, string> = {
  tomada_manual: "La tomó una persona",
  pidio_persona: "El cliente pidió hablar con una persona",
  consulta_no_resuelta: "El bot no pudo resolver la consulta",
};

/** Por qué está en manos de una persona (los códigos desconocidos caen a un texto genérico). */
export function etiquetaMotivo(motivo: string | null): string {
  return motivo !== null && Object.hasOwn(MOTIVOS, motivo)
    ? (MOTIVOS[motivo] as string)
    : "Derivada a una persona";
}

/** Primero lo que espera a alguien (derivada y sin dueño), después el resto en el orden recibido. */
export function ordenarBandeja<T extends Pick<ConversacionResumen, "estado" | "tomadaPor">>(
  conversaciones: readonly T[],
): T[] {
  const espera = (c: T) => (c.estado === "humano" && c.tomadaPor === null ? 0 : 1);
  return conversaciones
    .map((c, i) => ({ c, i }))
    .sort((a, b) => espera(a.c) - espera(b.c) || a.i - b.i)
    .map((x) => x.c);
}

export async function obtenerConversacionPanel(
  db: Db,
  ctx: Ctx,
  conversacionId: string,
): Promise<ConversacionDetalle | null> {
  if (!esUuid(conversacionId)) return null;
  return obtenerConversacion(db, ctx, conversacionId, { limiteMensajes: 100 });
}

async function conCodigo<T>(
  fn: () => Promise<T>,
): Promise<{ ok: true; valor: T } | { ok: false; codigo: CodigoBandeja }> {
  try {
    return { ok: true, valor: await fn() };
  } catch (error) {
    if (error instanceof ConversacionError) return { ok: false, codigo: error.codigo };
    // Cualquier otra cosa (red, bug): solo el tipo, nunca el mensaje.
    console.error("bandeja: error inesperado", error instanceof Error ? error.name : "desconocido");
    return { ok: false, codigo: "error_base" };
  }
}

/** El bot se pausa en esa conversación y queda a nombre de quien la toma. */
export async function tomarPanel(
  db: Db,
  ctx: Ctx,
  conversacionId: string,
  ahora: Date,
): Promise<ResultadoBandeja> {
  if (!esUuid(conversacionId)) return { ok: false, codigo: "id_invalido" };
  const r = await conCodigo(() => tomarConversacion(db, ctx, { conversacionId, ahora }));
  return r.ok ? { ok: true } : r;
}

/** Le devuelve el control al bot (limpia la derivación y el dueño). */
export async function devolverAlBotPanel(
  db: Db,
  ctx: Ctx,
  conversacionId: string,
): Promise<ResultadoBandeja> {
  if (!esUuid(conversacionId)) return { ok: false, codigo: "id_invalido" };
  const r = await conCodigo(() => devolverAlBot(db, ctx, { conversacionId }));
  return r.ok ? { ok: true } : r;
}

/**
 * Guarda la respuesta de la persona (pendiente de envío) y encola `enviar-mensaje-persona` para el
 * worker. Solo con la conversación en `humano` y dentro de la ventana de 24 h (la base lo exige).
 * Si la cola falla el mensaje queda guardado y `encolado: false` (el worker puede recogerlo).
 */
export async function responderPanel(
  db: Db,
  ctx: Ctx,
  input: { conversacionId: string; contenido: string },
  deps: { ahora: Date; encolar(payload: PayloadEnviarMensajePersona): Promise<void> },
): Promise<ResultadoBandeja<{ encolado: boolean }>> {
  if (!esUuid(input.conversacionId)) return { ok: false, codigo: "id_invalido" };
  const contenido = typeof input.contenido === "string" ? input.contenido.trim() : "";
  if (contenido.length === 0) return { ok: false, codigo: "sin_texto" };
  if (contenido.length > MENSAJE_CONTENIDO_MAX) return { ok: false, codigo: "texto_largo" };

  const r = await conCodigo(() =>
    responderComoPersona(db, ctx, {
      conversacionId: input.conversacionId,
      contenido,
      ahora: deps.ahora,
    }),
  );
  if (!r.ok) return r;
  try {
    await deps.encolar({ negocioId: ctx.negocioId, mensajeId: r.valor.mensajeId });
  } catch {
    // Solo el id: el contenido y el teléfono no se loguean.
    console.error("mensaje.persona_no_encolado", r.valor.mensajeId);
    return { ok: true, encolado: false };
  }
  return { ok: true, encolado: true };
}

export type AvisoBandeja = { tipo: "ok" | "error"; texto: string };

const ERRORES: Record<string, string> = {
  ya_tomada: "Otra persona ya tomó esta conversación.",
  ya_en_bot: "La conversación ya la atiende el bot.",
  no_esta_en_humano:
    "El bot atiende esta conversación (o se la devolvieron hace un instante). Tomala para contestar.",
  fuera_de_ventana:
    "Pasaron más de 24 horas desde el último mensaje del cliente, así que ya no se puede escribir texto libre: para retomar la conversación hace falta una plantilla aprobada de WhatsApp (todavía no se puede enviar desde el panel).",
  conversacion_no_encontrada: "No encontramos esa conversación.",
  sin_acceso: "No tenés acceso a esa conversación.",
  sin_texto: "Escribí un mensaje antes de enviar.",
  texto_largo: `El mensaje es demasiado largo (máximo ${MENSAJE_CONTENIDO_MAX} caracteres).`,
  id_invalido: "No encontramos esa conversación.",
  datos_invalidos: "El mensaje no es válido. Revisalo y probá de nuevo.",
  error_base: "No pudimos completar la acción. Probá de nuevo.",
};

const OK: Record<string, string> = {
  tomada: "Tomaste la conversación: el bot no va a contestar acá mientras la tengas vos.",
  devuelta: "Le devolviste la conversación al bot.",
  enviado: "Mensaje enviado: va a salir por WhatsApp en unos instantes.",
  guardado:
    "Guardamos el mensaje, pero el envío se demora. No lo vuelvas a escribir: sale cuando se normalice.",
};

/** Mensaje en español de un código de error (los desconocidos caen a un genérico). */
export function mensajeBandeja(codigo: string): AvisoBandeja {
  return {
    tipo: "error",
    texto: Object.hasOwn(ERRORES, codigo)
      ? (ERRORES[codigo] as string)
      : "No pudimos completar la acción. Probá de nuevo.",
  };
}

/** Aviso para un `?r=` de la URL: solo códigos conocidos (nunca texto arbitrario de la URL). */
export function avisoDeUrl(r: string | undefined): AvisoBandeja | null {
  if (r === undefined) return null;
  if (Object.hasOwn(OK, r)) return { tipo: "ok", texto: OK[r] as string };
  if (Object.hasOwn(ERRORES, r)) return mensajeBandeja(r);
  return null;
}
