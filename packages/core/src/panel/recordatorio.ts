import { type TipoDeEnvio, tipoDeEnvio } from "../bot/ventana.js";
import type { TurnoEstado } from "../pagos/estados.js";
import { minutosDeHora } from "../turnos/disponibilidad.js";
import { fechaLocalDe, localAInstante, parsearFecha, sumarDias } from "../turnos/tiempo.js";
import { DisponibilidadError } from "../turnos/types.js";

/** S8: hora local por defecto del recordatorio del día anterior. */
export const HORA_RECORDATORIO_POR_DEFECTO = "10:00";
/** Si el recordatorio se atrasó, solo se manda con al menos estas horas de anticipación. */
export const MIN_HORAS_RECORDATORIO_TARDIO = 3;

type Instante = number | Date;

function ms(v: Instante, campo: string): number {
  const t = v instanceof Date ? v.getTime() : v;
  if (!Number.isFinite(t)) throw new DisponibilidadError(`${campo}: instante inválido`);
  return t;
}

/**
 * Instante en que corresponde mandar el recordatorio: la `hora` local (HH:MM, por defecto 10:00)
 * del día calendario anterior al día local del turno. Depende solo del día del turno, no de su
 * hora, y es seguro con cambios de hora (DST).
 */
export function momentoRecordatorio(
  turnoInicio: Instante,
  zonaHoraria: string,
  hora: string = HORA_RECORDATORIO_POR_DEFECTO,
): Date {
  const min = minutosDeHora(hora, "hora del recordatorio");
  if (min >= 24 * 60) {
    throw new DisponibilidadError(
      `hora del recordatorio: hora inválida "${hora}" (se espera HH:MM)`,
    );
  }
  const inicio = ms(turnoInicio, "turnoInicio");
  const diaAnterior = sumarDias(fechaLocalDe(inicio, zonaHoraria), -1);
  return new Date(localAInstante(parsearFecha(diaAnterior) + min * 60_000, zonaHoraria).instante);
}

export type MotivoRecordatorio =
  | "en_horario"
  | "atrasado"
  | "todavia_no"
  | "reservado_despues"
  | "demasiado_tarde"
  | "no_reservado";

export type DecisionRecordatorio =
  | { enviar: true; motivo: "en_horario" | "atrasado"; tipo: TipoDeEnvio }
  | { enviar: false; motivo: "todavia_no"; cuando: Date }
  | { enviar: false; motivo: "reservado_despues" | "demasiado_tarde" | "no_reservado" };

export interface EntradaRecordatorio {
  turnoInicio: Instante;
  estado: TurnoEstado;
  zonaHoraria: string;
  /** Cuándo se confirmó la reserva (seña aprobada o turno creado sin seña). */
  reservadoEn: Instante;
  ahora: Instante;
  /** Hora local configurada. Por defecto 10:00. */
  hora?: string;
  /** Último mensaje entrante del cliente; define texto libre vs. plantilla. */
  ultimoMensajeClienteEn?: Instante | null;
  /** Horas mínimas de anticipación para mandar uno atrasado. Por defecto 3. */
  minHorasTardio?: number;
}

/**
 * Decide si hay que mandar el recordatorio ahora (pura; "una sola vez" lo garantiza el registro
 * de envíos en la base). Reglas, en orden:
 * 1. Solo turnos `reservado`.
 * 2. Antes del momento (`momentoRecordatorio`): esperar (`todavia_no`, con `cuando`).
 * 3. Si el turno se reservó en o después del momento (p. ej. la noche anterior), no se manda:
 *    el cliente acaba de recibir la confirmación (`reservado_despues`).
 * 4. Si el momento ya pasó con el turno reservado antes (worker caído), se manda de inmediato
 *    solo si faltan al menos `minHorasTardio` (3 h) para el turno (`atrasado`); si no, se salta
 *    (`demasiado_tarde`). Un turno ya empezado nunca recibe recordatorio.
 * 5. Al enviar, `tipo` es `texto_libre` con la ventana de 24 h abierta y `plantilla` si no
 *    (lo normal: el recordatorio sale día antes y la ventana suele estar cerrada).
 */
export function debeEnviarRecordatorio(entrada: EntradaRecordatorio): DecisionRecordatorio {
  if (entrada.estado !== "reservado") return { enviar: false, motivo: "no_reservado" };
  const inicio = ms(entrada.turnoInicio, "turnoInicio");
  const ahora = ms(entrada.ahora, "ahora");
  const reservado = ms(entrada.reservadoEn, "reservadoEn");
  const momento = momentoRecordatorio(inicio, entrada.zonaHoraria, entrada.hora);

  if (ahora < momento.getTime()) return { enviar: false, motivo: "todavia_no", cuando: momento };
  if (reservado >= momento.getTime()) return { enviar: false, motivo: "reservado_despues" };

  const minTardio = (entrada.minHorasTardio ?? MIN_HORAS_RECORDATORIO_TARDIO) * 3_600_000;
  const atrasado = ahora > momento.getTime();
  if (inicio - ahora < (atrasado ? minTardio : 0) || inicio <= ahora) {
    return { enviar: false, motivo: "demasiado_tarde" };
  }
  const tipo = tipoDeEnvio({ ultimoMensajeClienteEn: entrada.ultimoMensajeClienteEn, ahora });
  return { enviar: true, motivo: atrasado ? "atrasado" : "en_horario", tipo };
}
