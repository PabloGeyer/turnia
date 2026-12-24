import {
  diaSemana,
  fechaLocalDe,
  inicioDelDia,
  localAInstante,
  minutosDelDiaLocal,
  parsearFecha,
  sumarDias,
  validarZonaHoraria,
} from "../turnos/tiempo.js";
import type { FechaLocal } from "../turnos/types.js";
import { DisponibilidadError } from "../turnos/types.js";

/**
 * Cuándo toca mandar los resúmenes al dueño (S3, S7): a la hora local configurada del negocio. Funciones puras (sin reloj ni I/O);
 * "una sola vez por día" lo garantiza el registro de envíos (`notificacion_enviada`, clave = fecha local).
 */

/** Si el worker estuvo caído a la hora configurada, el resumen todavía sale hasta estas horas después (nunca el día siguiente). */
export const HORAS_GRACIA_RESUMEN = 3;

type Instante = number | Date;

export interface MomentoLocal {
  /** Fecha local `AAAA-MM-DD`. */
  fecha: FechaLocal;
  /** Hora local (0–23). */
  hora: number;
  /** Minutos desde la medianoche local. */
  minutos: number;
  /** 0 = domingo … 6 = sábado. */
  diaSemana: number;
}

export function momentoLocal(ahora: Instante, zonaHoraria: string): MomentoLocal {
  const t = ahora instanceof Date ? ahora.getTime() : ahora;
  if (!Number.isFinite(t)) throw new DisponibilidadError("ahora: instante inválido");
  validarZonaHoraria(zonaHoraria);
  const fecha = fechaLocalDe(t, zonaHoraria);
  const minutos = minutosDelDiaLocal(t, zonaHoraria);
  return { fecha, hora: Math.floor(minutos / 60), minutos, diaSemana: diaSemana(fecha) };
}

/** `[desde, hasta)` del día local (medianoche a medianoche; 23 o 25 h el día del cambio de hora). */
export function limitesDelDia(
  fecha: FechaLocal,
  zonaHoraria: string,
): { desde: Date; hasta: Date } {
  parsearFecha(fecha);
  validarZonaHoraria(zonaHoraria);
  return {
    desde: new Date(inicioDelDia(fecha, zonaHoraria)),
    hasta: new Date(localAInstante(parsearFecha(sumarDias(fecha, 1)), zonaHoraria).instante),
  };
}

export type DecisionResumen =
  | { enviar: true; fecha: FechaLocal }
  | { enviar: false; motivo: "todavia_no" | "muy_tarde" | "otro_dia" };

function enVentana(m: MomentoLocal, hora: number): DecisionResumen {
  if (!Number.isInteger(hora) || hora < 0 || hora > 23) {
    throw new DisponibilidadError("hora: debe ser un entero entre 0 y 23");
  }
  if (m.minutos < hora * 60) return { enviar: false, motivo: "todavia_no" };
  if (m.minutos >= (hora + HORAS_GRACIA_RESUMEN) * 60)
    return { enviar: false, motivo: "muy_tarde" };
  return { enviar: true, fecha: m.fecha };
}

/** Resumen diario: desde la hora local configurada hasta `HORAS_GRACIA_RESUMEN` después, el mismo día local. */
export function debeEnviarResumenDiario(e: {
  ahora: Instante;
  zonaHoraria: string;
  hora: number;
}): DecisionResumen {
  return enVentana(momentoLocal(e.ahora, e.zonaHoraria), e.hora);
}

/** Resumen semanal: igual, pero solo el día de la semana configurado (0 = domingo … 6 = sábado). */
export function debeEnviarResumenSemanal(e: {
  ahora: Instante;
  zonaHoraria: string;
  dia: number;
  hora: number;
}): DecisionResumen {
  const m = momentoLocal(e.ahora, e.zonaHoraria);
  if (m.diaSemana !== e.dia) return { enviar: false, motivo: "otro_dia" };
  return enVentana(m, e.hora);
}
