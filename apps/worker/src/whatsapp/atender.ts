import {
  botNegocio,
  ErrorEntradaBot,
  ErrorProveedor,
  type MensajeConversacion,
  type ResumenTurnoCliente,
  TEXTO_FALLO_BOT,
} from "@turnia/ai";
import { descifrarToken } from "@turnia/core";
import {
  asegurarUsuarioBot,
  type ConversacionParaBot,
  type EntrantePendiente,
  guardarTranscripcion,
  leerCatalogoBot,
  leerConfig,
  leerConversacionParaBot,
  leerWaCuentaParaEnvio,
  listarEntrantesPendientes,
  listarMensajesRecientes,
  listarTurnosDeCliente,
  marcarMensajesAtendidos,
  schema,
} from "@turnia/db";
import { ErrorWhatsApp } from "@turnia/whatsapp";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  CandadoPerdido,
  conPlazo,
  type DepsWhatsapp,
  FalloTransitorio,
  PlazoVencido,
} from "./deps.js";
import { crearEjecutor, derivarAPersona, MOTIVO_DERIVACION_BOT } from "./ejecutor.js";
import { enviarMensajeBot, reanudarEnvios } from "./enviar.js";
import { dentroDelLimite } from "./redis.js";
import { aLocalIso } from "./tiempo.js";

export const JOB_ATENDER_CONVERSACION = "atender-conversacion";

export const PayloadAtenderSchema = z.object({
  negocioId: z.uuid(),
  conversacionId: z.uuid(),
  mensajeId: z.uuid().optional(),
  waMessageId: z.string().min(1).max(256).optional(),
  media: z.object({ id: z.string().min(1).max(256), mime: z.string().min(1).max(128) }).optional(),
});

/** Un audio sin transcribir al que ningún job trae el audio: tras este tiempo se da por perdido. */
const AUDIO_ESPERA_MS = 2 * 60_000;
const MENSAJES_HISTORIAL = 20;

export const TEXTO_AUDIO_ILEGIBLE = "No pude escuchar bien tu audio. ¿Me lo escribís por acá?";
export const TEXTO_NO_SOPORTADO =
  "Por ahora solo puedo leer mensajes de texto y audios. ¿Me contás por escrito qué necesitás?";

export type ResultadoAtencion =
  | "sin_pendientes"
  | "humano"
  | "respondido"
  | "descartado"
  | "limite"
  | "fallo_seguro";

/** Un fallo del modelo o de la transcripción que reintentar puede arreglar (red, límite del proveedor, 5xx). */
function esTransitorioIA(error: unknown): boolean {
  if (error instanceof ErrorEntradaBot) return false;
  if (error instanceof ErrorProveedor) {
    const s = error.estado;
    if (s === undefined) return !/^(Formato de audio|El audio)/.test(error.message);
    return s === 408 || s === 429 || s >= 500;
  }
  return true;
}

async function transcribir(
  deps: DepsWhatsapp,
  conv: ConversacionParaBot,
  p: EntrantePendiente,
  media: { id: string; mime: string },
  ultimoIntento: boolean,
  candado: AbortSignal | undefined,
): Promise<boolean> {
  try {
    return await conPlazo(deps.plazoIaMs, candado, () =>
      descargarYTranscribir(deps, conv, p, media),
    );
  } catch (error) {
    if (error instanceof CandadoPerdido) throw error;
    const transitorio =
      error instanceof ErrorWhatsApp
        ? error.codigo === "red" || error.codigo === "rate_limit"
        : error instanceof PlazoVencido || esTransitorioIA(error);
    if (transitorio && !ultimoIntento) {
      deps.log("wa.audio_reintento", {
        motivo:
          error instanceof ErrorWhatsApp
            ? error.codigo
            : error instanceof PlazoVencido
              ? "plazo"
              : "ia",
      });
      throw new FalloTransitorio("audio_reintento");
    }
    deps.log("wa.audio_ilegible", {
      motivo:
        error instanceof ErrorWhatsApp
          ? error.codigo
          : error instanceof PlazoVencido
            ? "plazo"
            : "ia",
    });
    return false;
  }
}

async function descargarYTranscribir(
  deps: DepsWhatsapp,
  conv: ConversacionParaBot,
  p: EntrantePendiente,
  media: { id: string; mime: string },
): Promise<boolean> {
  {
    const cuenta = await leerWaCuentaParaEnvio(deps.db, conv.negocioId);
    if (!cuenta) return false;
    const accessToken = descifrarToken(cuenta.accessTokenCifrado, deps.clave);
    const { bytes, mime } = await deps.wa.descargarMedia({
      accessToken,
      mediaId: media.id,
      maxBytes: deps.audioMaxBytes,
    });
    const base = (mime || media.mime).split(";")[0]?.trim() || "audio/ogg";
    const texto = (await deps.stt.transcribir(bytes, base)).replace(/\s+/g, " ").trim();
    if (texto === "") return false;
    await guardarTranscripcion(deps.db, {
      conversacionId: conv.conversacionId,
      mensajeId: p.id,
      texto: texto.slice(0, 4096),
    });
    p.contenido = texto.slice(0, 4096);
    deps.log("wa.audio_transcripto", { conversacionId: conv.conversacionId });
    return true;
  }
}

function aMensajesDelModelo(
  mensajes: Awaited<ReturnType<typeof listarMensajesRecientes>>,
): MensajeConversacion[] {
  const salida: MensajeConversacion[] = [];
  for (const m of mensajes) {
    if (m.contenido === null) continue;
    if (m.direccion === "entrante") salida.push({ rol: "usuario", texto: m.contenido });
    // El link de la seña no vuelve al modelo: lo manda el sistema, no se repite.
    else if (m.tipo === "link_sena")
      salida.push({ rol: "asistente", texto: "[Le mandé el link para abonar la seña]" });
    else salida.push({ rol: "asistente", texto: m.contenido });
  }
  return salida;
}

/**
 * Atiende una conversación (S1, S6, S7). El job lo encola el webhook por cada mensaje; un candado por conversación (lo
 * toma `cola.ts`) hace que los mensajes de un mismo cliente se procesen de a uno y en orden. Cada ejecución:
 *   1. termina de enviar respuestas guardadas que no salieron;
 *   2. si una persona tiene la conversación → no contesta (marca los entrantes atendidos);
 *   3. transcribe el audio de este job (en memoria: nunca a disco ni al log), contesta lo no soportado;
 *   4. con todos los entrantes pendientes ya legibles corre al bot UNA vez (una ráfaga = una respuesta) y guarda la
 *      respuesta marcando los entrantes atendidos en la misma transacción, mandando `texto` y, aparte, el link de la seña.
 */
export async function atenderConversacion(
  deps: DepsWhatsapp,
  payload: z.infer<typeof PayloadAtenderSchema>,
  opciones: { ultimoIntento: boolean; signal?: AbortSignal },
): Promise<ResultadoAtencion> {
  const leer = async () => {
    const c = await leerConversacionParaBot(deps.db, payload.conversacionId);
    if (!c || c.negocioId !== payload.negocioId) return null;
    return c;
  };
  let conv = await leer();
  if (!conv) return "descartado";

  // 1. Respuestas guardadas y sin enviar (un reintento del job, o la red de seguridad).
  await reanudarEnvios(deps, conv, opciones.signal);
  conv = (await leer()) ?? conv;

  const pendientes = await listarEntrantesPendientes(deps.db, conv.conversacionId);
  if (pendientes.length === 0) return "sin_pendientes";
  const ahora = deps.ahora();
  const marcar = (ids: string[]) =>
    marcarMensajesAtendidos(deps.db, {
      conversacionId: payload.conversacionId,
      mensajeIds: ids,
      ahora: deps.ahora(),
    });

  // 2. Una persona tiene la conversación: el bot calla y esos mensajes no se contestan al devolverle el control.
  if (conv.estado === "humano" || conv.borrado) {
    await marcar(pendientes.map((p) => p.id));
    return "humano";
  }

  // Marcar leído (mejor esfuerzo: nunca falla el job por esto).
  if (payload.waMessageId) {
    void leerWaCuentaParaEnvio(deps.db, conv.negocioId)
      .then((cuenta) =>
        cuenta
          ? deps.wa.marcarLeido({
              accessToken: descifrarToken(cuenta.accessTokenCifrado, deps.clave),
              phoneNumberId: cuenta.phoneNumberId,
              waMessageId: payload.waMessageId as string,
            })
          : undefined,
      )
      .catch(() => {});
  }

  // 3. Audios y mensajes que el bot no entiende.
  const listos: EntrantePendiente[] = [];
  const noEntendidos: { id: string; texto: string }[] = [];
  for (const p of pendientes) {
    if (p.contenido !== null) {
      listos.push(p);
      continue;
    }
    if (p.tipo === "audio") {
      const propio = p.id === payload.mensajeId ? payload.media : undefined;
      if (propio) {
        if (await transcribir(deps, conv, p, propio, opciones.ultimoIntento, opciones.signal))
          listos.push(p);
        else noEntendidos.push({ id: p.id, texto: TEXTO_AUDIO_ILEGIBLE });
      } else if (ahora.getTime() - p.creadoAt.getTime() > AUDIO_ESPERA_MS) {
        // Ningún job trae su audio (se perdió el job): no se puede transcribir.
        noEntendidos.push({ id: p.id, texto: TEXTO_AUDIO_ILEGIBLE });
      }
      // Si no: su propio job (con el id del audio) lo va a transcribir; este no lo espera.
    } else {
      noEntendidos.push({ id: p.id, texto: TEXTO_NO_SOPORTADO });
    }
  }
  for (const n of noEntendidos) {
    await enviarMensajeBot(deps, {
      conv,
      tipo: "texto",
      texto: n.texto,
      claveEnvio: `aviso-${n.id}`,
      atendidos: [n.id],
      ...(opciones.signal ? { signal: opciones.signal } : {}),
    });
    await marcar([n.id]);
  }
  if (listos.length === 0) return noEntendidos.length > 0 ? "respondido" : "sin_pendientes";
  const ids = listos.map((p) => p.id);
  const ultimoListo = listos[listos.length - 1] as EntrantePendiente;

  // Límites de uso (costo del modelo y abuso).
  const hora = Math.floor(ahora.getTime() / 3_600_000);
  if (
    !(await dentroDelLimite(
      deps.redis,
      `bot:lim:conv:${conv.conversacionId}:${hora}`,
      deps.limites.porConversacionHora,
      3600,
    ))
  ) {
    deps.log("wa.limite_conversacion", { conversacionId: conv.conversacionId });
    await marcar(ids);
    await derivarAPersona(deps, conv.conversacionId, "limite_de_uso");
    return "limite";
  }
  if (
    !(await dentroDelLimite(
      deps.redis,
      `bot:lim:neg:${conv.negocioId}:${hora}`,
      deps.limites.porNegocioHora,
      3600,
    ))
  ) {
    // No se marcan: la red de seguridad los retoma cuando haya cupo.
    deps.log("wa.limite_negocio", { negocioId: conv.negocioId });
    return "limite";
  }

  // 4. El bot.
  const usuarioBotId = await asegurarUsuarioBot(deps.db, conv.negocioId);
  const ctx = { usuarioId: usuarioBotId, negocioId: conv.negocioId };
  const [{ config }, catalogo, turnos, historial, negocio] = await Promise.all([
    leerConfig(deps.dbApp, ctx),
    leerCatalogoBot(deps.dbApp, ctx),
    listarTurnosDeCliente(deps.dbApp, ctx, { clienteId: conv.clienteId, ahora }),
    listarMensajesRecientes(deps.db, {
      conversacionId: conv.conversacionId,
      limite: MENSAJES_HISTORIAL,
    }),
    deps.db
      .select({ nombre: schema.negocio.nombre })
      .from(schema.negocio)
      .where(eq(schema.negocio.id, conv.negocioId)),
  ]);
  // Lo que el cliente escribió y todavía no se contestó va al final, aunque un mensaje del bot (que no lo vio) lo haya
  // pasado en el historial: el modelo siempre responde a lo último que dijo el cliente.
  const idsListos = new Set(ids);
  const mensajes: MensajeConversacion[] = [
    ...aMensajesDelModelo(historial.filter((m) => !idsListos.has(m.id))),
    ...listos.map((p): MensajeConversacion => ({ rol: "usuario", texto: p.contenido as string })),
  ];
  if (mensajes[mensajes.length - 1]?.rol !== "usuario" || !negocio[0] || !conv.telefono) {
    deps.log("wa.sin_entrada_valida", { conversacionId: conv.conversacionId });
    await marcar(ids);
    return "descartado";
  }
  // Se aborta si vence el plazo del modelo o se pierde el candado: el ejecutor deja de actuar.
  const turnoCtl = new AbortController();
  const { ejecutor, estado } = crearEjecutor(deps, {
    negocioId: conv.negocioId,
    usuarioBotId,
    conversacionId: conv.conversacionId,
    clienteId: conv.clienteId,
    telefono: conv.telefono,
    nombre: conv.nombre,
    config,
    catalogo,
    signal: turnoCtl.signal,
  });
  const turnosCliente: ResumenTurnoCliente[] = turnos.map((t) => ({
    id: t.id,
    servicio: t.servicioNombre,
    profesional: t.profesionalNombre,
    inicio: aLocalIso(t.inicio, config.zonaHoraria),
    estado: t.estado,
  }));

  let resultado: Awaited<ReturnType<typeof botNegocio>>;
  try {
    const telefono = conv.telefono;
    const nombreNegocio = negocio[0].nombre;
    resultado = await conPlazo(deps.plazoIaMs, opciones.signal, (signal) => {
      signal.addEventListener("abort", () => turnoCtl.abort(), { once: true });
      return botNegocio({
        llm: deps.llm,
        ejecutor,
        negocio: { nombre: nombreNegocio },
        config,
        cliente: { ...(conv.nombre ? { nombre: conv.nombre } : {}), telefono },
        mensajes,
        turnosCliente,
        ahora,
        signal,
      });
    });
  } catch (error) {
    // Sin candado el turno ya no es nuestro: no se escribe ni se envía nada, el siguiente intento lo rehace.
    if (error instanceof CandadoPerdido) throw error;
    // Un reintento volvería a ejecutar las tools: si el bot ya tocó la agenda, no se repite.
    if (esTransitorioIA(error) && !opciones.ultimoIntento && !estado.huboEscrituras) {
      deps.log("wa.bot_reintento");
      throw new FalloTransitorio("bot_reintento");
    }
    deps.log("wa.bot_fallo", { ultimo: opciones.ultimoIntento });
    // Último recurso: el cliente no queda sin respuesta; una persona toma la conversación.
    await enviarMensajeBot(deps, {
      conv,
      tipo: "texto",
      texto: TEXTO_FALLO_BOT,
      claveEnvio: `resp-${ultimoListo.id}`,
      atendidos: ids,
      despuesDeGuardar: () => derivarAPersona(deps, conv.conversacionId, "error_del_bot"),
      ...(opciones.signal ? { signal: opciones.signal } : {}),
    });
    await marcar(ids);
    return "fallo_seguro";
  }

  if (opciones.signal?.aborted) throw new CandadoPerdido();

  // El link de la seña va aparte; su clave la comparte con `enviar-link-sena`: nunca sale dos veces.
  const reservaDelLink = resultado.linkSena
    ? estado.reservasConSena.find((r) => r.link === resultado.linkSena?.url)
    : undefined;
  if (resultado.error) deps.log("wa.bot_error", { error: resultado.error });

  const derivar = estado.derivar || resultado.derivado !== undefined;
  const envio = await enviarMensajeBot(deps, {
    conv,
    tipo: "texto",
    texto: resultado.texto,
    claveEnvio: `resp-${ultimoListo.id}`,
    atendidos: ids,
    ...(opciones.signal ? { signal: opciones.signal } : {}),
    ...(derivar
      ? {
          despuesDeGuardar: () => derivarAPersona(deps, conv.conversacionId, MOTIVO_DERIVACION_BOT),
        }
      : {}),
  });
  // Siempre atendidos, también si la respuesta no se guardó (humano, ventana): nada queda "pendiente" para siempre.
  await marcar(ids);
  if (derivar && envio.estado === "omitido") {
    // La respuesta no se guardó (persona tomó la conversación o ventana cerrada): igual queda derivada.
    await derivarAPersona(deps, conv.conversacionId, MOTIVO_DERIVACION_BOT).catch(() => {});
  }

  // Reservas con seña: el link sale como mensaje propio; si todavía no existe, lo manda `enviar-link-sena` cuando esté.
  const conLink = new Set<string>();
  if (resultado.linkSena && reservaDelLink) {
    const convActual = (await leer()) ?? conv;
    const enviado = await enviarMensajeBot(deps, {
      conv: convActual,
      tipo: "link_sena",
      autor: "sistema",
      texto: resultado.linkSena.mensaje,
      claveEnvio: `link-${reservaDelLink.pagoId}`,
      ...(opciones.signal ? { signal: opciones.signal } : {}),
      plantilla: {
        nombre: deps.plantillas.linkSena,
        parametros: [String(resultado.linkSena.monto), resultado.linkSena.url],
      },
    });
    if (enviado.estado !== "omitido") conLink.add(reservaDelLink.pagoId);
  }
  for (const r of estado.reservasConSena) {
    if (conLink.has(r.pagoId)) continue;
    // Detectado: reserva con seña cuyo link no salió en esta respuesta (L4).
    deps.log("wa.reserva_sin_link_enviado", { pagoId: r.pagoId });
    await deps.encolarAvisoLink({ negocioId: conv.negocioId, pagoId: r.pagoId }, 3000).catch(() => {
      deps.log("wa.aviso_link_no_encolado", { pagoId: r.pagoId });
    });
  }
  return "respondido";
}
