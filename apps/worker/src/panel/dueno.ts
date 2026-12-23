import { descifrarToken, ventanaAbierta } from "@turnia/core";
import {
  leerWaCuentaParaEnvio,
  reclamarNotificacion,
  type TipoNotificacion,
  ultimoMensajeDeTelefono,
} from "@turnia/db";
import { ErrorWhatsApp } from "@turnia/whatsapp";
import { CONFIG_PANEL_POR_DEFECTO } from "../config.js";
import type { DepsWhatsapp } from "../whatsapp/deps.js";
import { componentesPlantilla } from "../whatsapp/enviar.js";
import { dentroDelLimite } from "../whatsapp/redis.js";

/*
 * Mensajes al celular del dueño (Fase 6 · S3, S6, S7). Salen del WhatsApp del NEGOCIO (su `wa_cuenta`) hacia el celular verificado
 * del dueño; no son una conversación de cliente: no se guardan como `mensaje` (no aparecen en la bandeja de ningún cliente, aunque el
 * dueño tenga también un cliente con ese número). Constancia de cada envío: la fila de `notificacion_enviada` (tipo, clave, instante),
 * que se reclama ANTES de enviar: a lo sumo una vez por (negocio, tipo, clave), también con varios workers a la vez y con reintentos.
 * Un fallo del proveedor después de reclamar NO se reintenta (podría duplicar un aviso que sí llegó): se loguea el código y listo.
 *
 * Ventana de 24 h de Meta: si el dueño le escribió al número del negocio hace menos de 24 h (existe un cliente con su teléfono y su
 * último mensaje es reciente) va texto libre; si no, la plantilla aprobada del aviso (sin plantilla configurada, no se manda nada y NO
 * se reclama: cuando se configure, los avisos vigentes salen). Nada del texto, el celular ni el código se loguea.
 */

export interface EnvioDueno {
  negocioId: string;
  tipo: TipoNotificacion;
  /** Qué se avisa (id del turno, fecha local…): una sola vez por (negocio, tipo, clave). */
  clave: string;
  /** E.164 del dueño. */
  celular: string;
  texto: string;
  /** Plantilla de Meta para fuera de la ventana; `nombre` ausente = no configurada. */
  plantilla: { nombre: string | undefined; parametros: string[] };
}

export type ResultadoDueno =
  | { estado: "enviado" }
  | { estado: "ya_enviado" }
  | { estado: "omitido"; motivo: "sin_plantilla" | "limite" | "sin_cuenta" }
  | { estado: "fallido"; codigo: string };

export async function enviarAlDuenoUnaVez(
  deps: DepsWhatsapp,
  e: EnvioDueno,
): Promise<ResultadoDueno> {
  const ahora = deps.ahora();
  const ultimo = await ultimoMensajeDeTelefono(deps.db, {
    negocioId: e.negocioId,
    telefono: e.celular,
  });
  const enVentana = ventanaAbierta({ ultimoMensajeClienteEn: ultimo, ahora });
  if (!enVentana && !e.plantilla.nombre) {
    deps.log("panel.sin_plantilla", { tipo: e.tipo });
    return { estado: "omitido", motivo: "sin_plantilla" };
  }
  const tope = deps.panel?.maxDuenoHora ?? CONFIG_PANEL_POR_DEFECTO.maxDuenoHora;
  const hora = Math.floor(ahora.getTime() / 3_600_000);
  if (!(await dentroDelLimite(deps.redis, `panel:dueno:${e.negocioId}:${hora}`, tope, 3600))) {
    deps.log("panel.limite_dueno", { negocioId: e.negocioId, tipo: e.tipo });
    return { estado: "omitido", motivo: "limite" };
  }
  const cuenta = await leerWaCuentaParaEnvio(deps.db, e.negocioId);
  if (!cuenta) {
    deps.log("panel.sin_cuenta", { negocioId: e.negocioId, tipo: e.tipo });
    return { estado: "omitido", motivo: "sin_cuenta" };
  }
  // Reclamar ANTES de enviar: de acá en adelante este aviso ya no sale por otro camino.
  const { nuevo } = await reclamarNotificacion(deps.db, {
    negocioId: e.negocioId,
    tipo: e.tipo,
    clave: e.clave,
    ahora,
  });
  if (!nuevo) return { estado: "ya_enviado" };
  const para = e.celular.replace(/^\+/, "");
  try {
    const accessToken = descifrarToken(cuenta.accessTokenCifrado, deps.clave);
    if (enVentana) {
      await deps.wa.enviarTexto({
        accessToken,
        phoneNumberId: cuenta.phoneNumberId,
        para,
        texto: e.texto,
      });
    } else {
      await deps.wa.enviarPlantilla({
        accessToken,
        phoneNumberId: cuenta.phoneNumberId,
        para,
        nombre: e.plantilla.nombre as string,
        idioma: deps.plantillas.idioma,
        componentes: componentesPlantilla(e.plantilla.parametros),
      });
    }
  } catch (error) {
    const codigo =
      error instanceof ErrorWhatsApp
        ? error.codigo
        : error instanceof Error && error.name === "CifradoError"
          ? "token_ilegible"
          : "error_interno";
    deps.log("panel.dueno_fallido", { negocioId: e.negocioId, tipo: e.tipo, codigo });
    return { estado: "fallido", codigo };
  }
  deps.log("panel.dueno_enviado", { negocioId: e.negocioId, tipo: e.tipo, plantilla: !enVentana });
  return { estado: "enviado" };
}

/** Una línea sin saltos ni caracteres de control y de largo acotado: para repetir texto que escribió un tercero (nombre del cliente). */
export function linea(valor: string, max = 60): string {
  let salida = "";
  for (const c of valor) {
    const n = c.charCodeAt(0);
    salida += n < 0x20 || n === 0x7f ? " " : c;
  }
  const limpio = salida.replace(/\s+/g, " ").trim();
  return limpio.length > max ? `${limpio.slice(0, max - 1).trimEnd()}…` : limpio;
}
