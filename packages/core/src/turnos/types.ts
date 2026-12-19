/** Local calendar date in the negocio's timezone, "YYYY-MM-DD". */
export type FechaLocal = string;
/** Local wall-clock time, "HH:MM" (24 h; "24:00" is allowed only as a franja end). */
export type HoraLocal = string;
/** Weekday, 0 = domingo … 6 = sábado (same as Date#getUTCDay). */
export type DiaSemana = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** A weekly opening window, in local time. Split shifts are several franjas for one day (S5). */
export interface Franja {
  dia: DiaSemana;
  desde: HoraLocal;
  hasta: HoraLocal;
}

/** Negocio config relevant to availability. Every option has a documented default. */
export interface NegocioConfig {
  /** IANA timezone. Default "America/Argentina/Buenos_Aires". */
  zonaHoraria?: string;
  /** Grid step in minutes, aligned to local time. Default 15 (S6). */
  grillaMin?: number;
  /** Minimum notice in minutes. Default 60 (S8). */
  anticipacionMinMin?: number;
  /** Maximum notice in days. Default 30 (S8). */
  anticipacionMaxDias?: number;
  /** Whether the negocio opens on feriados. Default false (S9). */
  atiendeFeriados?: boolean;
  /** Negocio opening hours (S5). */
  franjas: readonly Franja[];
}

export interface Servicio {
  id: string;
  /** Visible length of the turno, in minutes (> 0). */
  duracionMin: number;
  /** Extra minutes the professional stays busy after the service. Default 0 (S11). */
  margenMin?: number;
}

export interface Profesional {
  id: string;
  /** Ids of the servicios this professional performs (S7). */
  servicioIds: readonly string[];
  /** Own franjas; when present (even empty) they replace the negocio's (S5). */
  franjas?: readonly Franja[];
  /** Days off by local date (S5). */
  francos?: readonly FechaLocal[];
  /** Recurring weekly days off (S5). */
  diasFranco?: readonly DiaSemana[];
}

/**
 * Closed period for the whole negocio, or for one professional when
 * `profesionalId` is set (S9). Either whole local days (`desde`/`hasta`,
 * both inclusive) or an instant range (`inicio` inclusive, `fin` exclusive).
 */
export type Bloqueo = { profesionalId?: string } & (
  | { desde: FechaLocal; hasta: FechaLocal }
  | { inicio: Date; fin: Date }
);

/** Existing turno occupying a professional. `fin` already includes the servicio's margen. */
export interface TurnoOcupado {
  profesionalId: string;
  inicio: Date;
  fin: Date;
}

export interface Consulta {
  servicioId: string;
  /** A professional id or "cualquiera" ("me da igual", S4). */
  profesionalId: string | "cualquiera";
  /** First local date, inclusive. */
  desde: FechaLocal;
  /** Last local date, inclusive. */
  hasta: FechaLocal;
  /** Current instant, injected (never read from the clock). */
  ahora: Date;
}

export interface DisponibilidadInput {
  negocio: NegocioConfig;
  servicios: readonly Servicio[];
  profesionales: readonly Profesional[];
  bloqueos?: readonly Bloqueo[];
  feriados?: readonly FechaLocal[];
  turnosOcupados?: readonly TurnoOcupado[];
  consulta: Consulta;
}

/** A bookable start time. `fin = inicio + duracionMin` (margin not included). */
export interface Slot {
  inicio: Date;
  fin: Date;
  /** Free professionals at this start time, sorted by id. */
  profesionalIds: string[];
}

export const ZONA_HORARIA_POR_DEFECTO = "America/Argentina/Buenos_Aires";
export const GRILLA_MIN_POR_DEFECTO = 15;
export const ANTICIPACION_MIN_POR_DEFECTO = 60;
export const ANTICIPACION_MAX_DIAS_POR_DEFECTO = 30;

/** Thrown for malformed input, with a Spanish message naming the offending field. */
export class DisponibilidadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DisponibilidadError";
  }
}
