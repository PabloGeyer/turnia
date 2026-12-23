import { debeEnviarRecordatorio } from "@turnia/core";
import {
  asegurarConversacionDeCliente,
  asegurarUsuarioBot,
  claveRecordatorio,
  leerConversacionParaBot,
  leerTurnoDelNegocio,
  reclamarNotificacion,
  type TurnoParaRecordar,
  turnosParaRecordar,
} from "@turnia/db";
import { CONFIG_PANEL_POR_DEFECTO } from "../config.js";
import type { DepsWhatsapp } from "../whatsapp/deps.js";
import { enviarMensajeBot } from "../whatsapp/enviar.js";
import { type Candado, tomarCandado } from "../whatsapp/redis.js";
import { diaYHora } from "../whatsapp/tiempo.js";
import { linea } from "./dueno.js";
import { codigoDeError } from "./errores.js";

/*
 * Recordatorio del día anterior (Fase 6 · S4, S8). Un barrido periódico mira los turnos `reservado` que empiezan en las próximas ~50 h
 * y, por cada uno, `debeEnviarRecordatorio` (core) decide con la zona y la hora del negocio (10:00 por defecto): a su hora, atrasado solo
 * con ≥ 3 h de anticipación, nunca si se reservó después del momento, nunca uno empezado. Entonces:
 *   1. se toma el candado de la conversación (si lo tiene otro job, este turno espera al próximo barrido);
 *   2. se vuelve a leer el turno (¿sigue reservado y es de este cliente?);
 *   3. se RECLAMA `notificacion_enviada('recordatorio', turnoId)`: solo UN barrido, de cuantos corran a la vez, sigue;
 *   4. se manda la plantilla con los botones «Confirmo» / «Cancelar» (siempre plantilla: los botones solo existen en ella; también
 *      con la ventana abierta), guardada como mensaje del sistema en la conversación del cliente, a lo sumo una vez.
 * Sin respuesta no pasa nada: el turno sigue. La respuesta la maneja `responder-recordatorio`.
 */

/** Cuánto hacia adelante mirar: el momento del recordatorio está entre ~1 h y 48 h antes del turno (+1 h por el cambio de hora). */
const HORIZONTE_MS = 50 * 3_600_000;
const PAGINA = 200;
const MAX_PAGINAS = 5;

export const textoRecordatorio = (p: { servicio: string; cuando: string; negocio: string }) =>
  `⏰ Recordatorio: tenés turno de ${p.servicio} el ${p.cuando} en ${p.negocio}. ¿Venís? Tocá «Confirmo» o «Cancelar».`;

export interface ResultadoBarridoRecordatorios {
  enviados: number;
  /** Candidatos que todavía no tocan o ya no corresponden (según `debeEnviarRecordatorio`). */
  descartados: number;
  /** Cliente o turno cambiaron, otro job tiene la conversación, o ya estaba reclamado. */
  salteados: number;
  fallidos: number;
  sinPlantilla: boolean;
}

export async function barrerRecordatorios(
  deps: DepsWhatsapp,
): Promise<ResultadoBarridoRecordatorios> {
  const r: ResultadoBarridoRecordatorios = {
    enviados: 0,
    descartados: 0,
    salteados: 0,
    fallidos: 0,
    sinPlantilla: false,
  };
  const plantilla = deps.plantillas.recordatorio;
  if (!plantilla) {
    deps.log("panel.recordatorio_sin_plantilla");
    r.sinPlantilla = true;
    return r;
  }
  const tope =
    deps.panel?.maxRecordatoriosBarrido ?? CONFIG_PANEL_POR_DEFECTO.maxRecordatoriosBarrido;
  const ahora = deps.ahora();
  const hasta = new Date(ahora.getTime() + HORIZONTE_MS);
  const usuariosBot = new Map<string, string>();
  let despues: { inicio: Date; turnoId: string } | undefined;
  for (let pagina = 0; pagina < MAX_PAGINAS && r.enviados < tope; pagina++) {
    const candidatos = await turnosParaRecordar(deps.db, {
      desde: ahora,
      hasta,
      limite: PAGINA,
      ...(despues ? { despues } : {}),
    });
    for (const c of candidatos) {
      if (r.enviados >= tope) break;
      const decision = debeEnviarRecordatorio({
        turnoInicio: c.inicio,
        estado: "reservado",
        zonaHoraria: c.zonaHoraria,
        reservadoEn: c.reservadoEn,
        ahora,
        hora: `${String(c.recordatorioHora).padStart(2, "0")}:00`,
        ultimoMensajeClienteEn: c.ultimoMensajeClienteAt,
      });
      if (!decision.enviar) {
        r.descartados++;
        continue;
      }
      try {
        const estado = await enviarUno(deps, c, plantilla, usuariosBot);
        if (estado === "enviado") r.enviados++;
        else if (estado === "fallido") r.fallidos++;
        else r.salteados++;
      } catch (error) {
        r.fallidos++;
        deps.log("panel.recordatorio_error", {
          negocioId: c.negocioId,
          codigo: codigoDeError(error),
        });
      }
    }
    const ultimo = candidatos[candidatos.length - 1];
    if (candidatos.length < PAGINA || !ultimo) break;
    despues = { inicio: ultimo.inicio, turnoId: ultimo.turnoId };
  }
  if (r.enviados + r.fallidos > 0) deps.log("panel.recordatorios", { ...r });
  return r;
}

async function enviarUno(
  deps: DepsWhatsapp,
  c: TurnoParaRecordar,
  plantilla: string,
  usuariosBot: Map<string, string>,
): Promise<"enviado" | "fallido" | "salteado"> {
  const ahora = deps.ahora();
  const conversacionId =
    c.conversacionId ??
    (await asegurarConversacionDeCliente(deps.db, {
      negocioId: c.negocioId,
      clienteId: c.clienteId,
      ahora,
    }));
  if (!conversacionId) return "salteado";
  const candado: Candado | null = await tomarCandado(
    deps.redis,
    `bot:lock:${conversacionId}`,
    60_000,
  );
  if (!candado) return "salteado";
  try {
    const conv = await leerConversacionParaBot(deps.db, conversacionId);
    if (!conv || conv.borrado || conv.clienteId !== c.clienteId || conv.negocioId !== c.negocioId) {
      return "salteado";
    }
    let usuarioId = usuariosBot.get(c.negocioId);
    if (!usuarioId) {
      usuarioId = await asegurarUsuarioBot(deps.db, c.negocioId);
      usuariosBot.set(c.negocioId, usuarioId);
    }
    const turno = await leerTurnoDelNegocio(
      deps.dbApp,
      { usuarioId, negocioId: c.negocioId },
      c.turnoId,
    );
    if (turno?.estado !== "reservado" || turno.clienteId !== c.clienteId) return "salteado";
    const { nuevo } = await reclamarNotificacion(deps.db, {
      negocioId: c.negocioId,
      tipo: "recordatorio",
      clave: claveRecordatorio(c.turnoId),
      ahora,
    });
    if (!nuevo) return "salteado";
    const cuando = diaYHora(c.inicio, ahora, c.zonaHoraria);
    const servicio = linea(c.servicioNombre, 40);
    const negocio = linea(c.negocioNombre, 40);
    const e = await enviarMensajeBot(deps, {
      conv,
      tipo: "texto",
      autor: "sistema",
      texto: textoRecordatorio({ servicio, cuando, negocio }),
      claveEnvio: `recordatorio-${c.turnoId}`,
      soloPlantilla: true,
      unaVez: true,
      signal: candado.signal,
      plantilla: {
        nombre: plantilla,
        parametros: [servicio, cuando, negocio],
        botones: [`rec:c:${c.turnoId}`, `rec:x:${c.turnoId}`],
      },
    });
    deps.log("panel.recordatorio", { negocioId: c.negocioId, estado: e.estado });
    return e.estado === "enviado" || e.estado === "ya_enviado"
      ? "enviado"
      : e.estado === "fallido"
        ? "fallido"
        : "salteado";
  } finally {
    await candado.liberar();
  }
}
