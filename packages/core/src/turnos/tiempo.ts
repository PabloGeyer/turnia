import { DisponibilidadError, type FechaLocal } from "./types.js";

const DIA_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zona: string): Intl.DateTimeFormat {
  let f = formatters.get(zona);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: zona,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
    } catch {
      throw new DisponibilidadError(`zona horaria desconocida: ${zona}`);
    }
    formatters.set(zona, f);
  }
  return f;
}

export function validarZonaHoraria(zona: string): void {
  formatter(zona);
}

/** Wall-clock reading of an instant, encoded as if it were UTC ("wall ms"). */
function reloj(instante: number, zona: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(zona).formatToParts(new Date(instante))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return Date.UTC(
    p.year ?? 0,
    (p.month ?? 1) - 1,
    p.day ?? 1,
    p.hour ?? 0,
    p.minute ?? 0,
    p.second ?? 0,
  );
}

function offset(instante: number, zona: string): number {
  const base = instante - (((instante % 1000) + 1000) % 1000);
  return reloj(base, zona) - base;
}

/**
 * Converts a local wall-clock time (encoded as UTC ms) to an instant.
 * Repeated hour (DST end): first occurrence. Nonexistent hour (DST start):
 * `existe` is false and the instant is the one right after the gap.
 */
export function localAInstante(pared: number, zona: string): { instante: number; existe: boolean } {
  const antes = offset(pared - DIA_MS, zona);
  const despues = offset(pared + DIA_MS, zona);
  const candidatos = [...new Set([antes, despues])]
    .map((o) => pared - o)
    .filter((c) => reloj(c, zona) === pared)
    .sort((a, b) => a - b);
  const primero = candidatos[0];
  if (primero !== undefined) return { instante: primero, existe: true };
  return { instante: pared - antes, existe: false };
}

const FECHA = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parses "YYYY-MM-DD" to the UTC ms of that date at 00:00 (wall encoding). */
export function parsearFecha(fecha: FechaLocal, campo = "fecha"): number {
  const m = FECHA.exec(fecha);
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : Number.NaN;
  if (!m || Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== fecha) {
    throw new DisponibilidadError(`${campo}: fecha inválida "${fecha}" (se espera YYYY-MM-DD)`);
  }
  return ms;
}

export function sumarDias(fecha: FechaLocal, dias: number): FechaLocal {
  return new Date(parsearFecha(fecha) + dias * DIA_MS).toISOString().slice(0, 10);
}

export function diaSemana(fecha: FechaLocal): number {
  return new Date(parsearFecha(fecha)).getUTCDay();
}

/** Instant at which the local date starts. */
export function inicioDelDia(fecha: FechaLocal, zona: string): number {
  return localAInstante(parsearFecha(fecha), zona).instante;
}

/** Local date of an instant. */
export function fechaLocalDe(instante: number, zona: string): FechaLocal {
  return new Date(reloj(instante, zona)).toISOString().slice(0, 10);
}

/** Minutes elapsed since local midnight, as read on the wall clock (0–1439). */
export function minutosDelDiaLocal(instante: number, zona: string): number {
  const pared = reloj(instante, zona);
  return Math.floor((((pared % DIA_MS) + DIA_MS) % DIA_MS) / 60_000);
}
