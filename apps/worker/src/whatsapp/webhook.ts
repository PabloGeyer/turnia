import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizarTelefonoAR, verificarFirmaMeta } from "@turnia/core";
import {
  ClienteError,
  ConversacionError,
  MENSAJE_CONTENIDO_MAX,
  type MensajeEntranteInput,
  type MensajeEntranteResultado,
  validarTelefonoE164,
} from "@turnia/db";
import { type EventoWhatsApp, type MensajeEntrante, parsearWebhook } from "@turnia/whatsapp";
import {
  type PayloadResponderRecordatorio,
  parsearPayloadBoton,
} from "../panel/respuesta-recordatorio.js";
import { extraerRespuestasBoton, type RespuestaBoton } from "./botones.js";
import type { LogBot } from "./log.js";

export const WA_WEBHOOK_PATH = "/webhooks/whatsapp";
export const WA_WEBHOOK_MAX_BYTES_POR_DEFECTO = 256 * 1024;
const CHALLENGE_REGEX = /^[A-Za-z0-9_-]{1,200}$/;

/**
 * Lo que viaja a la cola: solo ids (nunca el texto, el teléfono ni el nombre del cliente). El texto se lee de la base
 * al atender; `media` es el id opaco del audio en Meta y su mime, para descargarlo y transcribirlo.
 */
export interface PayloadAtender {
  negocioId: string;
  conversacionId: string;
  /** El entrante que originó el job (el job atiende además todos los pendientes de la conversación). Ausente en la red de seguridad. */
  mensajeId?: string;
  /** `wamid` del entrante: para marcarlo leído. */
  waMessageId?: string;
  media?: { id: string; mime: string };
}

export interface WebhookWaDeps {
  /** `WA_APP_SECRET`. Sin él el POST falla cerrado (503). */
  appSecret: string | undefined;
  /** `WA_VERIFY_TOKEN`. Sin él el handshake falla cerrado (403). */
  verifyToken: string | undefined;
  maxBytes?: number;
  ahora: () => Date;
  /** `negocioPorPhoneNumberId` (`wa_cuenta`): `null` = número que no es de ningún negocio. */
  negocioDe: (phoneNumberId: string) => Promise<string | null>;
  registrarEntrante: (input: MensajeEntranteInput) => Promise<MensajeEntranteResultado>;
  marcarAtendidos: (i: {
    conversacionId: string;
    mensajeIds: string[];
    ahora: Date;
  }) => Promise<unknown>;
  registrarEstado: (i: {
    negocioId: string;
    waMessageId: string;
    estado: "enviado" | "entregado" | "leido" | "fallido";
  }) => Promise<unknown>;
  encolar: (payload: PayloadAtender) => Promise<void>;
  /**
   * Fase 6: la respuesta a un botón del recordatorio («Confirmo» / «Cancelar») no la atiende el bot (no pasa por el modelo): se
   * encola aparte. Sin esta función el botón se trata como un mensaje que el bot no soporta (comportamiento de la Fase 5).
   */
  encolarRespuestaBoton?: (payload: PayloadResponderRecordatorio) => Promise<void>;
  log?: LogBot;
}

function responder(
  res: ServerResponse,
  status: number,
  body: unknown,
  opciones: { cerrar?: boolean; texto?: boolean } = {},
): void {
  res.writeHead(status, {
    "content-type": opciones.texto ? "text/plain; charset=utf-8" : "application/json",
    "x-content-type-options": "nosniff",
    ...(opciones.cerrar ? { connection: "close" } : {}),
  });
  res.end(opciones.texto ? String(body) : JSON.stringify(body));
}

type Lectura = { ok: true; cuerpo: Buffer } | { ok: false };

/** Raw bytes (the signature is computed over them), capped by `maxBytes`. */
async function leerCuerpo(req: IncomingMessage, maxBytes: number): Promise<Lectura> {
  const declarado = Number(req.headers["content-length"]);
  if (Number.isFinite(declarado) && declarado > maxBytes) return { ok: false };
  const trozos: Buffer[] = [];
  let total = 0;
  for await (const trozo of req) {
    const b = trozo as Buffer;
    total += b.length;
    if (total > maxBytes) return { ok: false };
    trozos.push(b);
  }
  return { ok: true, cuerpo: Buffer.concat(trozos) };
}

/** Quita los caracteres de control (menos tab y saltos de línea si `conservarEspacios`); `por` los reemplaza. */
function sinControl(texto: string, por: string, conservarEspacios: boolean): string {
  let salida = "";
  for (const c of texto) {
    const n = c.charCodeAt(0);
    const espacio = n === 9 || n === 10 || n === 13;
    salida += n === 0x7f || (n <= 0x1f && !(conservarEspacios && espacio)) ? por : c;
  }
  return salida;
}

/** El nombre del perfil de WhatsApp lo elige el cliente: se limpia (o se descarta) para que nunca tire el mensaje. */
function nombreSeguro(nombre: string | undefined): string | undefined {
  const limpio = sinControl(nombre ?? "", " ", false)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
    .trim();
  return limpio === "" ? undefined : limpio;
}

const huella = (v: string) => createHash("sha256").update(v, "utf8").digest();

/** E.164 del `wa_id` de Meta (dígitos, sin "+"): celulares argentinos normalizados; cualquier otro país tal cual. */
export function telefonoDeWaId(de: string): string | null {
  const ar = normalizarTelefonoAR(de);
  if (ar.ok) return ar.e164;
  if (!/^\d{8,15}$/.test(de)) return null;
  return validarTelefonoE164(`+${de}`);
}

function contenidoDe(
  e: MensajeEntrante,
): { tipo: "texto" | "audio" | "otro"; contenido: string | null } | null {
  if (e.tipoMensaje === "audio") return { tipo: "audio", contenido: null };
  if (e.tipoMensaje === "otros") return { tipo: "otro", contenido: null };
  const limpio = sinControl(e.texto ?? "", "", true).trim();
  if (limpio === "") return null;
  return { tipo: "texto", contenido: limpio.slice(0, MENSAJE_CONTENIDO_MAX) };
}

/**
 * `GET /webhooks/whatsapp` (handshake de Meta) y `POST /webhooks/whatsapp` (entregas).
 *
 * POST: cuerpo crudo con tope (413) → `X-Hub-Signature-256` con `WA_APP_SECRET` sobre los bytes crudos (401 sin
 * detalles; sin secreto 503: falla cerrado) → JSON y forma (`parsearWebhook`, 400) → por cada evento: el negocio sale
 * del `phone_number_id` (número desconocido: se ignora con log), el mensaje se registra idempotente por `wa_message_id`
 * y se encola un job por conversación (el job se identifica por el mensaje: las reentregas se colapsan); los estados
 * de entrega actualizan `estado_envio`. Si la base o la cola fallan responde 500 para que Meta reintente: todo es idempotente.
 */
export function crearManejadoresWhatsapp(deps: WebhookWaDeps): {
  verificar: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  recibir: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
} {
  const maxBytes = deps.maxBytes ?? WA_WEBHOOK_MAX_BYTES_POR_DEFECTO;
  const log: LogBot = deps.log ?? (() => {});

  async function verificar(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const q = new URL(req.url ?? "/", "http://localhost").searchParams;
    const token = q.get("hub.verify_token");
    const challenge = q.get("hub.challenge");
    const esperado = deps.verifyToken;
    const tokenOk = !!esperado && !!token && timingSafeEqual(huella(token), huella(esperado));
    if (
      q.get("hub.mode") !== "subscribe" ||
      !tokenOk ||
      !challenge ||
      !CHALLENGE_REGEX.test(challenge)
    ) {
      log("wa.verificacion_rechazada", { motivo: esperado ? "datos" : "sin_token" });
      responder(res, 403, "forbidden", { texto: true });
      return;
    }
    responder(res, 200, challenge, { texto: true });
  }

  async function procesarMensaje(
    e: MensajeEntrante,
    negocioId: string,
    boton?: RespuestaBoton,
  ): Promise<void> {
    const telefono = telefonoDeWaId(e.de);
    // Botón del recordatorio: queda en la conversación como un mensaje de texto con lo que tocó («Confirmo»).
    const accionBoton =
      boton && deps.encolarRespuestaBoton ? parsearPayloadBoton(boton.payload) : null;
    const c = accionBoton
      ? {
          tipo: "texto" as const,
          contenido:
            sinControl(boton?.texto ?? "", "", false)
              .trim()
              .slice(0, 100) || (accionBoton.accion === "confirmo" ? "Confirmo" : "Cancelar"),
        }
      : contenidoDe(e);
    if (!telefono || !c) {
      log("wa.mensaje_descartado", { motivo: telefono ? "sin_contenido" : "telefono_invalido" });
      return;
    }
    const ahora = deps.ahora();
    // El reloj de Meta no mueve la ventana hacia el futuro.
    const instante = e.timestamp.getTime() > ahora.getTime() ? ahora : e.timestamp;
    let r: MensajeEntranteResultado;
    try {
      r = await deps.registrarEntrante({
        negocioId,
        telefono,
        ...(nombreSeguro(e.nombrePerfil) ? { nombre: nombreSeguro(e.nombrePerfil) as string } : {}),
        waMessageId: e.waMessageId,
        tipo: c.tipo,
        contenido: c.contenido,
        ahora: instante,
      });
    } catch (error) {
      if (
        (error instanceof ConversacionError || error instanceof ClienteError) &&
        error.codigo === "datos_invalidos"
      ) {
        log("wa.mensaje_descartado", { motivo: "datos_invalidos" });
        return;
      }
      throw error;
    }
    if (accionBoton && deps.encolarRespuestaBoton) {
      // No lo atiende el bot: se marca atendido YA (ningún job de conversación lo manda al modelo) y lo responde su propio job,
      // idempotente por el mensaje (también ante una reentrega, que puede haber perdido el job).
      await deps.marcarAtendidos({
        conversacionId: r.conversacionId,
        mensajeIds: [r.mensajeId],
        ahora,
      });
      await deps.encolarRespuestaBoton({
        negocioId,
        conversacionId: r.conversacionId,
        mensajeId: r.mensajeId,
        accion: accionBoton.accion,
        turnoId: accionBoton.turnoId,
      });
      log("wa.boton_recibido", { conversacionId: r.conversacionId, accion: accionBoton.accion });
      return;
    }
    if (!r.duplicado && !r.debeResponderBot) {
      // En humano: nadie del bot lo va a contestar y no debe quedar "pendiente" para cuando le devuelvan el control.
      await deps.marcarAtendidos({
        conversacionId: r.conversacionId,
        mensajeIds: [r.mensajeId],
        ahora,
      });
      log("wa.mensaje_en_humano", { conversacionId: r.conversacionId });
      return;
    }
    // También una reentrega: el primer intento pudo haber perdido el job (Redis caído). El jobId colapsa lo repetido.
    await deps.encolar({
      negocioId,
      conversacionId: r.conversacionId,
      mensajeId: r.mensajeId,
      waMessageId: e.waMessageId,
      ...(e.tipoMensaje === "audio" && e.mediaId
        ? { media: { id: e.mediaId, mime: e.mime ?? "audio/ogg" } }
        : {}),
    });
    log("wa.mensaje_recibido", { conversacionId: r.conversacionId, duplicado: r.duplicado });
  }

  async function procesarEvento(
    e: EventoWhatsApp,
    negocios: Map<string, string | null>,
    botones: Map<string, RespuestaBoton>,
  ): Promise<void> {
    let negocioId = negocios.get(e.phoneNumberId);
    if (negocioId === undefined) {
      negocioId = await deps.negocioDe(e.phoneNumberId);
      negocios.set(e.phoneNumberId, negocioId);
    }
    if (!negocioId) {
      log("wa.numero_desconocido");
      return;
    }
    if (e.tipo === "mensaje") {
      await procesarMensaje(e, negocioId, botones.get(e.waMessageId));
      return;
    }
    await deps.registrarEstado({ negocioId, waMessageId: e.waMessageId, estado: e.estado });
    if (e.estado === "fallido") log("wa.envio_fallido", { codigoMeta: e.error?.codigo ?? null });
  }

  async function recibir(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rechazar = (status: number, estado: string, motivo: string, cerrar = false) => {
      log("wa.webhook_rechazado", { motivo });
      responder(res, status, { status: estado }, { cerrar });
      if (cerrar) res.on("finish", () => req.destroy());
    };
    if (!deps.appSecret) {
      rechazar(503, "unavailable", "sin_secreto", true);
      return;
    }
    const lectura = await leerCuerpo(req, maxBytes);
    if (!lectura.ok) {
      rechazar(413, "payload_too_large", "cuerpo_grande", true);
      return;
    }
    const cabecera = req.headers["x-hub-signature-256"];
    const firma = verificarFirmaMeta({
      firmaHeader: typeof cabecera === "string" ? cabecera : undefined,
      cuerpoCrudo: lectura.cuerpo,
      secretoApp: deps.appSecret,
    });
    if (!firma.ok) {
      rechazar(401, "unauthorized", firma.motivo);
      return;
    }
    let eventos: EventoWhatsApp[];
    let botones = new Map<string, RespuestaBoton>();
    try {
      const json: unknown = JSON.parse(lectura.cuerpo.toString("utf8"));
      eventos = parsearWebhook(json);
      botones = extraerRespuestasBoton(json);
    } catch {
      rechazar(400, "bad_request", "forma_invalida");
      return;
    }
    const negocios = new Map<string, string | null>();
    let fallo = false;
    for (const e of eventos) {
      try {
        await procesarEvento(e, negocios, botones);
      } catch {
        fallo = true;
        log("wa.webhook_error", { etapa: "procesar_evento" });
      }
    }
    if (fallo) {
      responder(res, 500, { status: "error" });
      return;
    }
    responder(res, 200, { status: "ok" });
  }

  return { verificar, recibir };
}
