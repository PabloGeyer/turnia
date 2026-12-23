import { descifrarToken, ventanaAbierta } from "@turnia/core";
import {
  type ConversacionParaBot,
  leerWaCuentaParaEnvio,
  listarSalientesPendientes,
  marcarEstadoEnvio,
  registrarMensajeSaliente,
} from "@turnia/db";
import { type ComponentePlantilla, ErrorWhatsApp } from "@turnia/whatsapp";
import { CandadoPerdido, type DepsWhatsapp, FalloTransitorio } from "./deps.js";

/** Una respuesta guardada y sin enviar más vieja que esto ya no se manda sola (el cliente ya siguió con otra cosa). */
export const MAX_EDAD_REANUDAR_MS = 10 * 60_000;

export interface PlantillaEnvio {
  /** `undefined` = no hay plantilla aprobada configurada para este mensaje. */
  nombre: string | undefined;
  /** Parámetros de texto del cuerpo, en orden. */
  parametros: string[];
  /**
   * Fase 6: payloads de los botones de respuesta rápida de la plantilla, en orden (el índice del botón es su posición). El
   * texto de cada botón lo fija la plantilla aprobada; el payload vuelve en la respuesta del cliente (nunca se confía solo en él).
   */
  botones?: string[];
}

export interface EnvioBot {
  conv: ConversacionParaBot;
  tipo: "texto" | "link_sena";
  texto: string;
  /** Clave de idempotencia (única por negocio): un reintento no crea ni manda un segundo mensaje. */
  claveEnvio: string;
  /** Qué plantilla usar si la ventana de 24 h está cerrada. */
  plantilla?: PlantillaEnvio;
  /**
   * `bot` (por defecto): chat del bot, se calla si una persona tiene la conversación. `sistema`: aviso (link de la seña,
   * confirmación del pago) que sale igual con una persona a cargo; misma ventana de 24 h y plantilla fuera de ella.
   */
  autor?: "bot" | "sistema";
  /** Entrantes que esta respuesta atiende: se marcan en la misma transacción que la guarda. */
  atendidos?: string[];
  /** Señal del candado: abortada = no se guarda ni se envía nada (el siguiente job lo rehace). */
  signal?: AbortSignal;
  /**
   * Fase 6: siempre por plantilla, también con la ventana de 24 h abierta (los botones del recordatorio solo existen en la
   * plantilla). Sin plantilla configurada no se manda nada.
   */
  soloPlantilla?: boolean;
  /**
   * Fase 6: «a lo sumo una vez». Un fallo del proveedor (red, límite) NO queda `pendiente` para reintentar —un reintento podría
   * duplicar un mensaje que sí llegó—: el mensaje queda `fallido` y se devuelve el código. Para avisos cuyo envío ya se reclamó.
   */
  unaVez?: boolean;
  /** Se llama entre guardar y enviar (p. ej. derivar a una persona: la respuesta ya quedó guardada). */
  despuesDeGuardar?: () => Promise<void>;
}

export type ResultadoEnvio =
  | { estado: "enviado"; mensajeId: string; plantilla: boolean }
  | { estado: "ya_enviado"; mensajeId: string }
  | {
      estado: "omitido";
      motivo: "humano" | "fuera_de_ventana" | "cliente_borrado" | "sin_plantilla";
    }
  | { estado: "fallido"; mensajeId: string; codigo: string };

/** Los parámetros de una plantilla no admiten saltos de línea ni tabulaciones. */
export function parametro(valor: string): string {
  return (
    valor
      .replace(/[\r\n\t]+/g, " ")
      .replace(/ {2,}/g, " ")
      .trim()
      .slice(0, 1000) || "-"
  );
}

/** Cuerpo (parámetros de texto) y, si hay, un botón de respuesta rápida por payload. */
export function componentesPlantilla(
  parametros: string[],
  botones: string[] = [],
): ComponentePlantilla[] {
  return [
    {
      type: "body",
      parameters: parametros.map((p) => ({ type: "text" as const, text: parametro(p) })),
    },
    ...botones.map(
      (payload, i): ComponentePlantilla => ({
        type: "button",
        sub_type: "quick_reply",
        index: String(i),
        parameters: [{ type: "payload", payload }],
      }),
    ),
  ];
}

const PERMANENTES = new Set([
  "token_invalido",
  "fuera_de_ventana",
  "plantilla_invalida",
  "numero_invalido",
  "respuesta_invalida",
  "media_demasiado_grande",
]);

async function marcar(
  deps: DepsWhatsapp,
  mensajeId: string,
  estado: "enviado" | "fallido" | "cancelado",
  waMessageId?: string,
): Promise<void> {
  for (let intento = 1; ; intento++) {
    try {
      await marcarEstadoEnvio(deps.db, {
        mensajeId,
        estado,
        ...(waMessageId ? { waMessageId } : {}),
      });
      return;
    } catch (error) {
      if (intento >= 3) {
        // Lo enviado ya salió: no se relanza (el reintento lo mandaría de nuevo).
        if (estado === "enviado") {
          deps.log("wa.estado_no_guardado", { mensajeId });
          return;
        }
        throw error;
      }
    }
  }
}

/** Fase 6: WhatsApp del negocio inservible (sin cuenta, token ilegible o revocado): el dueño se entera (mejor esfuerzo). */
function avisarProblema(deps: DepsWhatsapp, negocioId: string): void {
  void deps.incidente?.({ negocioId, motivo: "whatsapp_desconectado" })?.catch(() => {
    deps.log("wa.incidente_no_encolado", { motivo: "whatsapp_desconectado" });
  });
}

/**
 * Manda por WhatsApp un mensaje YA guardado (`pendiente`): descifra el token del negocio, llama a la Cloud API y
 * deja el estado (`enviado` + id de Meta, o `fallido`). Un error transitorio (red, límite) lo deja `pendiente` y lanza
 * `FalloTransitorio` para que el job reintente (la clave de idempotencia evita duplicar).
 */
export async function completarEnvio(
  deps: DepsWhatsapp,
  conv: ConversacionParaBot,
  mensajeId: string,
  que:
    | { texto: string }
    | { plantilla: { nombre: string; parametros: string[]; botones?: string[] }; idioma: string },
  signal?: AbortSignal,
  opciones: { unaVez?: boolean } = {},
): Promise<ResultadoEnvio> {
  if (signal?.aborted) throw new CandadoPerdido();
  if (conv.borrado || !conv.telefono) {
    await marcar(deps, mensajeId, "cancelado");
    return { estado: "omitido", motivo: "cliente_borrado" };
  }
  const cuenta = await leerWaCuentaParaEnvio(deps.db, conv.negocioId);
  if (!cuenta) {
    await marcar(deps, mensajeId, "fallido");
    deps.log("wa.envio_sin_cuenta", { negocioId: conv.negocioId });
    avisarProblema(deps, conv.negocioId);
    return { estado: "fallido", mensajeId, codigo: "sin_cuenta" };
  }
  let accessToken: string;
  try {
    accessToken = descifrarToken(cuenta.accessTokenCifrado, deps.clave);
  } catch {
    await marcar(deps, mensajeId, "fallido");
    deps.log("wa.token_ilegible", { negocioId: conv.negocioId });
    avisarProblema(deps, conv.negocioId);
    return { estado: "fallido", mensajeId, codigo: "token_ilegible" };
  }
  const para = conv.telefono.replace(/^\+/, "");
  if (signal?.aborted) throw new CandadoPerdido();
  try {
    const r =
      "texto" in que
        ? await deps.wa.enviarTexto({
            accessToken,
            phoneNumberId: cuenta.phoneNumberId,
            para,
            texto: que.texto,
          })
        : await deps.wa.enviarPlantilla({
            accessToken,
            phoneNumberId: cuenta.phoneNumberId,
            para,
            nombre: que.plantilla.nombre,
            idioma: que.idioma,
            componentes: componentesPlantilla(que.plantilla.parametros, que.plantilla.botones),
          });
    await marcar(deps, mensajeId, "enviado", r.waMessageId);
    return { estado: "enviado", mensajeId, plantilla: !("texto" in que) };
  } catch (error) {
    if (!(error instanceof ErrorWhatsApp)) throw error;
    if (PERMANENTES.has(error.codigo)) {
      await marcar(deps, mensajeId, "fallido");
      deps.log("wa.envio_fallido_permanente", {
        negocioId: conv.negocioId,
        codigo: error.codigo,
        ...(error.codigoMeta ? { codigoMeta: error.codigoMeta } : {}),
      });
      if (error.codigo === "token_invalido") avisarProblema(deps, conv.negocioId);
      return { estado: "fallido", mensajeId, codigo: error.codigo };
    }
    if (opciones.unaVez) {
      await marcar(deps, mensajeId, "fallido");
      deps.log("wa.envio_fallido_una_vez", { negocioId: conv.negocioId, codigo: error.codigo });
      return { estado: "fallido", mensajeId, codigo: error.codigo };
    }
    deps.log("wa.envio_reintento", { codigo: error.codigo });
    throw new FalloTransitorio(`wa_${error.codigo}`);
  }
}

/**
 * Guarda y envía un mensaje del bot:
 *   1. ventana de 24 h cerrada → plantilla aprobada si hay una configurada; si no, NO se manda nada (se loguea el motivo);
 *   2. `registrarMensajeSaliente` (guard bot ↔ persona, ventana, idempotencia por `claveEnvio`): solo si dice `enviar`
 *      se llama a WhatsApp; `humano` = una persona tomó la conversación y el bot se calla;
 *   3. `completarEnvio`.
 */
export async function enviarMensajeBot(
  deps: DepsWhatsapp,
  envio: EnvioBot,
): Promise<ResultadoEnvio> {
  const { conv } = envio;
  if (envio.signal?.aborted) throw new CandadoPerdido();
  if (conv.borrado || !conv.telefono) return { estado: "omitido", motivo: "cliente_borrado" };
  const plantillaConfigurada = envio.plantilla?.nombre
    ? { nombre: envio.plantilla.nombre, parametros: envio.plantilla.parametros }
    : null;
  const intentar = async (comoPlantilla: boolean) => {
    const r = await registrarMensajeSaliente(deps.db, {
      conversacionId: conv.conversacionId,
      tipo: comoPlantilla ? "plantilla" : envio.tipo,
      contenido: envio.texto,
      ahora: deps.ahora(),
      claveEnvio: envio.claveEnvio,
      ...(envio.autor ? { autor: envio.autor } : {}),
      ...(envio.atendidos ? { atendidos: envio.atendidos } : {}),
    });
    return r;
  };

  let comoPlantilla =
    envio.soloPlantilla === true ||
    !ventanaAbierta({
      ultimoMensajeClienteEn: conv.ultimoMensajeClienteAt,
      ahora: deps.ahora(),
    });
  if (comoPlantilla && !plantillaConfigurada) {
    deps.log("wa.fuera_de_ventana_sin_plantilla", { negocioId: conv.negocioId, tipo: envio.tipo });
    return { estado: "omitido", motivo: "sin_plantilla" };
  }
  let r = await intentar(comoPlantilla);
  if (!r.enviar && r.motivo === "fuera_de_ventana" && !comoPlantilla) {
    // La base cerró la ventana justo ahora (el borde de las 24 h): con plantilla se puede; sin ella, nada.
    if (!plantillaConfigurada) {
      deps.log("wa.fuera_de_ventana_sin_plantilla", {
        negocioId: conv.negocioId,
        tipo: envio.tipo,
      });
      return { estado: "omitido", motivo: "sin_plantilla" };
    }
    comoPlantilla = true;
    r = await intentar(true);
  }
  if (!r.enviar) {
    if (r.motivo === "ya_enviado") return { estado: "ya_enviado", mensajeId: r.mensajeId };
    deps.log("wa.mensaje_omitido", { motivo: r.motivo });
    return { estado: "omitido", motivo: r.motivo };
  }
  await envio.despuesDeGuardar?.();
  return completarEnvio(
    deps,
    conv,
    r.mensajeId,
    comoPlantilla && plantillaConfigurada
      ? {
          plantilla: {
            ...plantillaConfigurada,
            ...(envio.plantilla?.botones ? { botones: envio.plantilla.botones } : {}),
          },
          idioma: deps.plantillas.idioma,
        }
      : { texto: envio.texto },
    envio.signal,
    envio.unaVez ? { unaVez: true } : {},
  );
}

/**
 * Termina de enviar las respuestas del bot que se guardaron pero no salieron (un job que murió entre guardar y enviar,
 * o un error transitorio de WhatsApp). Más viejas que `MAX_EDAD_REANUDAR_MS` se cancelan. Las plantillas no se
 * reanudan acá: su parámetros viven en el job que las pidió, que reintenta por su cuenta.
 */
export async function reanudarEnvios(
  deps: DepsWhatsapp,
  conv: ConversacionParaBot,
  signal?: AbortSignal,
): Promise<number> {
  const pendientes = await listarSalientesPendientes(deps.db, conv.conversacionId);
  let enviados = 0;
  for (const p of pendientes) {
    if (p.tipo === "plantilla") continue;
    if (deps.ahora().getTime() - p.creadoAt.getTime() > MAX_EDAD_REANUDAR_MS) {
      await marcar(deps, p.id, "cancelado");
      deps.log("wa.envio_vencido", { conversacionId: conv.conversacionId });
      continue;
    }
    const r = await completarEnvio(deps, conv, p.id, { texto: p.contenido }, signal);
    if (r.estado === "enviado") enviados++;
  }
  return enviados;
}
