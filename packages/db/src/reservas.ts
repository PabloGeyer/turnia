import {
  type Bloqueo,
  calcularDisponibilidad,
  calcularSena,
  type DiaSemana,
  DisponibilidadError,
  elegirProfesional,
  type Franja,
  type NegocioConfig,
  type Profesional,
  type SenaConfig,
  type SenaOverride,
  type Servicio,
  type Slot,
  senaReembolsable,
  type TurnoOcupado,
} from "@turnia/core";
import { and, asc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/** Active tenant: the usuario (member) acting on a negocio. Every operation runs under RLS for it. */
export interface TenantContext {
  usuarioId: string;
  negocioId: string;
}

export type Turno = typeof schema.turno.$inferSelect;

// ---------------------------------------------------------------------------
// Domain errors
// ---------------------------------------------------------------------------

export type ReservaCodigo =
  /** Another booking already occupies the professional at that time (exclusion constraint / lost race). */
  | "horario_ocupado"
  /** The start time is not offered: outside the franjas, off the grid, feriado, bloqueo, anticipación. */
  | "horario_no_disponible"
  | "servicio_no_disponible"
  | "profesional_no_disponible"
  | "cliente_invalido"
  | "datos_invalidos"
  | "zona_horaria_invalida"
  | "turno_no_encontrado"
  | "turno_ya_cancelado"
  | "turno_no_cancelable"
  | "turno_pasado"
  /** Marking attendance (Fase 6): the turno is not `reservado` (cancelado, pendiente_sena, or already marked the other way). */
  | "turno_no_marcable"
  /** Marking attendance (Fase 6): the turno has not started yet. */
  | "turno_futuro"
  /** The database guards (trigger on turno) rejected a write the app thought valid, e.g. the servicio changed mid-booking. */
  | "reserva_invalida"
  /** Any other database error during the write; details are withheld (they can carry client data). */
  | "error_base";

/** Expected, recoverable failure of a reservation operation. `codigo` is stable; `message` is Spanish. */
export class ReservaError extends Error {
  constructor(
    readonly codigo: ReservaCodigo,
    message: string,
  ) {
    super(message);
    this.name = "ReservaError";
  }
}

/**
 * The horario is taken. Raised when the exclusion constraint rejects the insert
 * (SQLSTATE 23P01), when two concurrent overlapping inserts deadlock (40P01, one
 * of them is aborted as the victim) and when the recheck inside the transaction
 * already sees another turno there. Raw 23P01/40P01 never reach the caller.
 */
export class HorarioOcupadoError extends ReservaError {
  constructor(message = "El horario ya está ocupado") {
    super("horario_ocupado", message);
    this.name = "HorarioOcupadoError";
  }
}

/** Internal: a HorarioOcupadoError that is worth retrying in a fresh transaction. */
class ConflictoTransitorio extends HorarioOcupadoError {}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MIN_MS = 60_000;
const DIA_MS = 86_400_000;
const NOMBRE_CLIENTE_MAX = 100;
const MAX_INTENTOS = 5;
/** `pendiente_sena` also occupies the horario until it expires or is confirmed (Fase 4, S6). */
const ESTADOS_OCUPAN = ["pendiente_sena", "reservado", "completado", "ausente"] as const;
/** Minutes a pendiente_sena turno keeps the horario when the negocio has no config row. */
export const PLAZO_PAGO_POR_DEFECTO_MIN = 30;

export function sqlstateDe(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === "string" ? code : undefined;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validarInstante(valor: unknown, campo: string): Date {
  if (!(valor instanceof Date) || Number.isNaN(valor.getTime())) {
    throw new ReservaError("datos_invalidos", `${campo} debe ser un instante válido`);
  }
  return valor;
}

function validarFecha(valor: unknown, campo: string): string {
  if (typeof valor !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(valor)) {
    throw new ReservaError("datos_invalidos", `${campo} debe ser una fecha YYYY-MM-DD`);
  }
  return valor;
}

/** Trims and validates the client data of a turno (name and phone are free-form user input). */
function validarCliente(cliente: { nombre: string; telefono: string }): {
  nombre: string;
  telefono: string;
} {
  const nombre = typeof cliente?.nombre === "string" ? cliente.nombre.trim() : "";
  if (nombre.length === 0 || nombre.length > NOMBRE_CLIENTE_MAX || hasControlChars(nombre)) {
    throw new ReservaError(
      "cliente_invalido",
      `El nombre del cliente es obligatorio (hasta ${NOMBRE_CLIENTE_MAX} caracteres, sin caracteres de control)`,
    );
  }
  const telefono = typeof cliente?.telefono === "string" ? cliente.telefono.trim() : "";
  const digitos = telefono.replace(/\D/g, "").length;
  if (!/^\+?\d[\d ()-]{5,24}$/.test(telefono) || digitos < 8 || digitos > 15) {
    throw new ReservaError(
      "cliente_invalido",
      "El teléfono del cliente debe tener entre 8 y 15 dígitos (puede incluir +, espacios, paréntesis y guiones)",
    );
  }
  return { nombre, telefono };
}

function validarZona(zona: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zona });
  } catch {
    throw new ReservaError(
      "zona_horaria_invalida",
      `La zona horaria del negocio no es válida: ${zona}`,
    );
  }
}

/** Local calendar date ("YYYY-MM-DD") of an instant in a validated IANA zone. */
function fechaLocalDe(instante: Date, zona: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zona,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instante);
}

/**
 * Maps a raw database error of a write on turno to a domain error:
 * 23P01 (exclusion) and 40P01 (deadlock) → `HorarioOcupadoError`; 23514 (the
 * guard trigger / CHECKs) → `ReservaError("reserva_invalida")`. The latter keeps
 * only the constraint name: drizzle's "Failed query … params …" text carries the
 * client's name and phone and must never reach callers or logs. Any other
 * database error (a SQLSTATE, or a drizzle "Failed query" wrapper) becomes a
 * generic `ReservaError("error_base")` without the original as cause, for the
 * same reason. Non-database errors (domain errors, bugs) are returned untouched.
 */
export function traducirErrorReserva(error: unknown): unknown {
  const code = sqlstateDe(error);
  if (code === "23P01" || code === "40P01") return new HorarioOcupadoError();
  if (code === "23514") {
    const e = error as { constraint?: unknown; cause?: { constraint?: unknown } };
    const constraint = e.cause?.constraint ?? e.constraint;
    return new ReservaError(
      "reserva_invalida",
      typeof constraint === "string"
        ? `La base rechazó la reserva (${constraint})`
        : "La base rechazó la reserva",
    );
  }
  if (error instanceof ReservaError) return error;
  const message = error instanceof Error ? error.message : "";
  if ((code !== undefined && /^[0-9A-Z]{5}$/.test(code)) || message.startsWith("Failed query")) {
    return new ReservaError("error_base", "No pudimos guardar la reserva. Probá de nuevo.");
  }
  return error;
}

/**
 * Serializes bookings per professional for the rest of the transaction
 * (`pg_advisory_xact_lock`, so no UPDATE privilege or row policy is needed).
 * Concurrent overlapping inserts into the exclusion constraint otherwise wait
 * on each other and deadlock (40P01, detected after deadlock_timeout = 1 s).
 * With the lock, the second booking waits BEFORE reading availability and then
 * sees the first one committed. Several locks are always taken in ascending id
 * order, so two transactions can never wait on each other.
 */
async function bloquearProfesionales(tx: Db, ids: readonly string[]): Promise<void> {
  for (const id of [...ids].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`turno:${id}`}, 0))`);
  }
}

async function pausa(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Loading the facts the engine needs (always inside the tenant transaction)
// ---------------------------------------------------------------------------

interface DatosDisponibilidad {
  zona: string;
  config: typeof schema.configTurnos.$inferSelect | undefined;
  servicioRow: typeof schema.servicio.$inferSelect;
  negocio: NegocioConfig;
  servicio: Servicio;
  profesionales: Profesional[];
  bloqueos: Bloqueo[];
  feriados: string[];
  turnosOcupados: TurnoOcupado[];
}

/** `time` columns come back as "HH:MM:SS"; the engine wants "HH:MM". */
const hhmm = (t: string): string => t.slice(0, 5);

function aFranja(f: typeof schema.franjaHoraria.$inferSelect): Franja {
  return {
    dia: f.diaSemana as Franja["dia"],
    desde: hhmm(f.desde),
    hasta: hhmm(f.hasta),
  };
}

async function cargarDatos(
  tx: Db,
  negocioId: string,
  q: { servicioId: string; profesionalId: string | "cualquiera"; desde: string; hasta: string },
): Promise<DatosDisponibilidad> {
  const [config] = await tx
    .select()
    .from(schema.configTurnos)
    .where(eq(schema.configTurnos.negocioId, negocioId));
  const zona = config?.zonaHoraria ?? "America/Argentina/Buenos_Aires";
  validarZona(zona);

  const [servicioRow] = await tx
    .select()
    .from(schema.servicio)
    .where(and(eq(schema.servicio.id, q.servicioId), eq(schema.servicio.negocioId, negocioId)));
  if (!servicioRow?.activo) {
    throw new ReservaError("servicio_no_disponible", "El servicio no existe o está inactivo");
  }

  // Active professionals who perform this servicio (S7).
  const habilitados = await tx
    .select({
      id: schema.profesional.id,
      diasFranco: schema.profesional.diasFranco,
      horariosPropios: schema.profesional.horariosPropios,
    })
    .from(schema.profesional)
    .innerJoin(
      schema.profesionalServicio,
      and(
        eq(schema.profesionalServicio.profesionalId, schema.profesional.id),
        eq(schema.profesionalServicio.negocioId, schema.profesional.negocioId),
      ),
    )
    .where(
      and(
        eq(schema.profesional.negocioId, negocioId),
        eq(schema.profesional.activo, true),
        eq(schema.profesionalServicio.servicioId, q.servicioId),
      ),
    );
  const ids = habilitados.map((p) => p.id);
  if (q.profesionalId !== "cualquiera" && !ids.includes(q.profesionalId)) {
    throw new ReservaError(
      "profesional_no_disponible",
      "El profesional no existe, está inactivo o no realiza este servicio",
    );
  }

  const franjas = await tx
    .select()
    .from(schema.franjaHoraria)
    .where(
      and(
        eq(schema.franjaHoraria.negocioId, negocioId),
        ids.length > 0
          ? or(
              isNull(schema.franjaHoraria.profesionalId),
              inArray(schema.franjaHoraria.profesionalId, ids),
            )
          : isNull(schema.franjaHoraria.profesionalId),
      ),
    );

  // Instant window with a day of slack on both ends (zone offsets are < 1 day).
  const desde = new Date(Date.parse(`${q.desde}T00:00:00Z`) - DIA_MS);
  const hasta = new Date(Date.parse(`${q.hasta}T00:00:00Z`) + 2 * DIA_MS);

  // Francos and vacaciones are bloqueos (of one professional or of the whole negocio).
  const bloqueoRows = await tx
    .select()
    .from(schema.bloqueo)
    .where(
      and(
        eq(schema.bloqueo.negocioId, negocioId),
        gt(schema.bloqueo.fin, desde),
        lt(schema.bloqueo.inicio, hasta),
      ),
    );

  // Only 'nacional' feriados close the negocio (S9); 'puente' and 'no_laborable'
  // stay open unless the negocio blocks them explicitly (S13).
  const feriadoRows = await tx
    .select({ fecha: schema.feriado.fecha })
    .from(schema.feriado)
    .where(
      and(
        eq(schema.feriado.tipo, "nacional"),
        gte(schema.feriado.fecha, q.desde),
        lte(schema.feriado.fecha, q.hasta),
      ),
    );

  const turnoRows =
    ids.length === 0
      ? []
      : await tx
          .select({
            profesionalId: schema.turno.profesionalId,
            inicio: schema.turno.inicio,
            ocupadoHasta: schema.turno.ocupadoHasta,
          })
          .from(schema.turno)
          .where(
            and(
              eq(schema.turno.negocioId, negocioId),
              inArray(schema.turno.profesionalId, ids),
              inArray(schema.turno.estado, [...ESTADOS_OCUPAN]),
              gt(schema.turno.ocupadoHasta, desde),
              lt(schema.turno.inicio, hasta),
            ),
          );

  const negocio: NegocioConfig = {
    zonaHoraria: zona,
    ...(config
      ? {
          anticipacionMinMin: config.anticipacionMinMinutos,
          anticipacionMaxDias: config.anticipacionMaxDias,
          atiendeFeriados: config.atiendeFeriados,
        }
      : {}),
    franjas: franjas.filter((f) => f.profesionalId === null).map(aFranja),
  };

  const profesionales: Profesional[] = habilitados.map(({ id, diasFranco, horariosPropios }) => {
    const propias = franjas.filter((f) => f.profesionalId === id).map(aFranja);
    // Own franjas replace the negocio's (S5); "horarios propios" with none means the professional
    // does not work; otherwise follow the negocio. Weekly francos close whole weekdays.
    const base: Profesional = { id, servicioIds: [q.servicioId] };
    if (diasFranco.length > 0) base.diasFranco = diasFranco as DiaSemana[];
    return propias.length > 0 || horariosPropios ? { ...base, franjas: propias } : base;
  });

  return {
    zona,
    config,
    servicioRow,
    negocio,
    servicio: {
      id: servicioRow.id,
      duracionMin: servicioRow.duracionMin,
      margenMin: servicioRow.margenMin,
    },
    profesionales,
    bloqueos: bloqueoRows.map((b) => ({
      ...(b.profesionalId ? { profesionalId: b.profesionalId } : {}),
      inicio: b.inicio,
      fin: b.fin,
    })),
    feriados: feriadoRows.map((f) => f.fecha),
    turnosOcupados: turnoRows.map((t) => ({
      profesionalId: t.profesionalId,
      inicio: t.inicio,
      fin: t.ocupadoHasta,
    })),
  };
}

function calcular(
  datos: DatosDisponibilidad,
  consulta: {
    servicioId: string;
    profesionalId: string | "cualquiera";
    desde: string;
    hasta: string;
    ahora: Date;
  },
  conTurnos: boolean,
): Slot[] {
  try {
    return calcularDisponibilidad({
      negocio: datos.negocio,
      servicios: [datos.servicio],
      profesionales: datos.profesionales,
      bloqueos: datos.bloqueos,
      feriados: datos.feriados,
      turnosOcupados: conTurnos ? datos.turnosOcupados : [],
      consulta,
    });
  } catch (error) {
    if (error instanceof DisponibilidadError) {
      throw new ReservaError("datos_invalidos", error.message);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// consultarDisponibilidad
// ---------------------------------------------------------------------------

export interface ConsultaDisponibilidad {
  servicioId: string;
  /** A professional id or "cualquiera" ("me da igual", S4). */
  profesionalId: string | "cualquiera";
  /** First local date of the negocio's zone, "YYYY-MM-DD", inclusive. */
  desde: string;
  /** Last local date, inclusive. */
  hasta: string;
  /** Current instant, injected. */
  ahora: Date;
}

/**
 * Free start times of a servicio (S2: the only times that can be booked), under
 * the active tenant. Loads the negocio config, franjas (negocio + professional),
 * bloqueos, feriados, the active professionals who perform the servicio and the
 * occupied turnos, and runs the pure engine from `@turnia/core`.
 */
export async function consultarDisponibilidad(
  db: Db,
  ctx: TenantContext,
  consulta: ConsultaDisponibilidad,
): Promise<Slot[]> {
  assertUuid(consulta.servicioId, "servicioId");
  if (consulta.profesionalId !== "cualquiera") assertUuid(consulta.profesionalId, "profesionalId");
  const desde = validarFecha(consulta.desde, "desde");
  const hasta = validarFecha(consulta.hasta, "hasta");
  const ahora = validarInstante(consulta.ahora, "ahora");
  return withTenant(db, ctx, async (tx) => {
    const datos = await cargarDatos(tx, ctx.negocioId, {
      servicioId: consulta.servicioId,
      profesionalId: consulta.profesionalId,
      desde,
      hasta,
    });
    return calcular(datos, { ...consulta, desde, hasta, ahora }, true);
  });
}

// ---------------------------------------------------------------------------
// reservarTurno
// ---------------------------------------------------------------------------

export interface NuevaReserva {
  servicioId: string;
  /** A professional id or "cualquiera" (S4). */
  profesionalId: string | "cualquiera";
  inicio: Date;
  cliente: { nombre: string; telefono: string };
  /**
   * Fase 5: el cliente del negocio (tabla `cliente`) al que pertenece el turno. Opcional: los turnos cargados a mano
   * sin cliente siguen funcionando. Debe existir en el negocio activo y no estar borrado (`cliente_invalido`).
   */
  clienteId?: string;
  ahora: Date;
}

function senaDe(config: DatosDisponibilidad["config"]): SenaConfig {
  if (!config || config.senaTipo === "ninguna") return { tipo: "ninguna" };
  const valor = config.senaValor ?? 0;
  return config.senaTipo === "fija"
    ? { tipo: "fija", monto: valor }
    : { tipo: "porcentaje", porcentaje: valor };
}

function senaOverrideDe(s: typeof schema.servicio.$inferSelect): SenaOverride {
  switch (s.senaTipo) {
    case "heredar":
      return "heredar";
    case "ninguna":
      return { tipo: "ninguna" };
    case "fija":
      return { tipo: "fija", monto: s.senaValor ?? 0 };
    case "porcentaje":
      return { tipo: "porcentaje", porcentaje: s.senaValor ?? 0 };
  }
}

/**
 * Books inside an open tenant transaction. Recomputes availability for the exact
 * start (S2), picks the professional for "cualquiera" (S4), computes
 * fin = inicio + duración and ocupado_hasta = fin + margen (S11) and snapshots
 * precio and seña (S10) unless `snapshot` is given (reprogramar keeps the original).
 */
export async function reservarEnTx(
  tx: Db,
  ctx: TenantContext,
  input: NuevaReserva,
  snapshot?: { precio: number; senaMonto: number },
  opciones?: { conSena?: boolean },
): Promise<Turno> {
  const inicio = validarInstante(input.inicio, "inicio");
  const ahora = validarInstante(input.ahora, "ahora");
  const cliente = validarCliente(input.cliente);
  if (input.clienteId !== undefined) {
    assertUuid(input.clienteId, "clienteId");
    const [vivo] = await tx
      .select({ id: schema.cliente.id })
      .from(schema.cliente)
      .where(
        and(
          eq(schema.cliente.id, input.clienteId),
          eq(schema.cliente.negocioId, ctx.negocioId),
          isNull(schema.cliente.borradoAt),
        ),
      );
    if (!vivo) {
      throw new ReservaError(
        "cliente_invalido",
        "El cliente no existe en este negocio o fue eliminado",
      );
    }
  }

  // Serialize with every other booking that could take the same professional(s)
  // BEFORE reading availability (see bloquearProfesionales).
  if (input.profesionalId === "cualquiera") {
    const candidatos = await tx
      .select({ id: schema.profesional.id })
      .from(schema.profesional)
      .innerJoin(
        schema.profesionalServicio,
        and(
          eq(schema.profesionalServicio.profesionalId, schema.profesional.id),
          eq(schema.profesionalServicio.negocioId, schema.profesional.negocioId),
        ),
      )
      .where(
        and(
          eq(schema.profesional.negocioId, ctx.negocioId),
          eq(schema.profesional.activo, true),
          eq(schema.profesionalServicio.servicioId, input.servicioId),
        ),
      )
      .orderBy(asc(schema.profesional.id));
    await bloquearProfesionales(
      tx,
      candidatos.map((c) => c.id),
    );
  } else {
    await bloquearProfesionales(tx, [input.profesionalId]);
  }

  // The zone is needed to know which local date to load; read it first.
  const [config] = await tx
    .select({ zonaHoraria: schema.configTurnos.zonaHoraria })
    .from(schema.configTurnos)
    .where(eq(schema.configTurnos.negocioId, ctx.negocioId));
  const zonaPrevia = config?.zonaHoraria ?? "America/Argentina/Buenos_Aires";
  validarZona(zonaPrevia);
  const fecha = fechaLocalDe(inicio, zonaPrevia);

  const datos = await cargarDatos(tx, ctx.negocioId, {
    servicioId: input.servicioId,
    profesionalId: input.profesionalId,
    desde: fecha,
    hasta: fecha,
  });
  const consulta = {
    servicioId: input.servicioId,
    profesionalId: input.profesionalId,
    desde: fecha,
    hasta: fecha,
    ahora,
  };
  const objetivo = inicio.getTime();
  const slot = calcular(datos, consulta, true).find((s) => s.inicio.getTime() === objetivo);
  if (!slot) {
    // Offered by the rules but taken by another turno → occupied; otherwise it is not offered at all.
    const sinTurnos = calcular(datos, consulta, false).some((s) => s.inicio.getTime() === objetivo);
    if (sinTurnos) throw new HorarioOcupadoError();
    throw new ReservaError(
      "horario_no_disponible",
      "El horario no está disponible para este servicio",
    );
  }

  const profesionalId =
    input.profesionalId === "cualquiera"
      ? elegirProfesional(slot, datos.turnosOcupados, datos.zona)
      : input.profesionalId;

  const { servicioRow } = datos;
  const fin = slot.fin;
  const ocupadoHasta = new Date(fin.getTime() + servicioRow.margenMin * MIN_MS);
  const precio = snapshot?.precio ?? servicioRow.precio;
  const senaMonto =
    snapshot?.senaMonto ?? calcularSena(precio, senaDe(datos.config), senaOverrideDe(servicioRow));

  // Fase 4 (S6): with `conSena` and a seña to pay, the turno waits for the payment holding the
  // horario until `vence_at` = ahora + plazo (never later than the start). Without seña (0) it
  // is a plain reservado, exactly like reservarTurno.
  const pendiente = opciones?.conSena === true && snapshot === undefined && senaMonto > 0;
  const plazoMin = datos.config?.senaPlazoPagoMinutos ?? PLAZO_PAGO_POR_DEFECTO_MIN;
  const venceAt = pendiente
    ? new Date(Math.min(ahora.getTime() + plazoMin * MIN_MS, inicio.getTime()))
    : null;

  try {
    // A savepoint keeps the outer transaction usable if the constraint rejects the insert.
    const [fila] = await tx.transaction((sp) =>
      sp
        .insert(schema.turno)
        .values({
          negocioId: ctx.negocioId,
          profesionalId,
          servicioId: input.servicioId,
          clienteNombre: cliente.nombre,
          clienteTelefono: cliente.telefono,
          clienteId: input.clienteId ?? null,
          inicio,
          fin,
          ocupadoHasta,
          estado: pendiente ? "pendiente_sena" : "reservado",
          venceAt,
          precio,
          senaMonto,
        })
        .returning(),
    );
    if (!fila) throw new Error("el insert del turno no devolvió la fila");
    return fila;
  } catch (error) {
    const code = sqlstateDe(error);
    // With "cualquiera" a lost race may still leave another professional free
    // (only possible if the advisory lock was bypassed): a fresh transaction
    // recomputes and tries the next one.
    if (code === "40P01" || (code === "23P01" && input.profesionalId === "cualquiera")) {
      throw new ConflictoTransitorio();
    }
    throw traducirErrorReserva(error);
  }
}

/**
 * Runs a reservation transaction, retrying (bounded) when a concurrent insert
 * made us the deadlock victim (40P01) or, for "cualquiera", lost the race for
 * one professional while another may still be free. When retries run out the
 * caller still gets a `HorarioOcupadoError`, never a raw SQLSTATE.
 */
export async function conReintentos<T>(
  db: Db,
  ctx: TenantContext,
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  for (let intento = 1; ; intento++) {
    try {
      return await withTenant(db, ctx, fn);
    } catch (error) {
      const transitorio = error instanceof ConflictoTransitorio || sqlstateDe(error) === "40P01";
      if (!transitorio) throw traducirErrorReserva(error);
      if (intento >= MAX_INTENTOS) throw new HorarioOcupadoError();
      await pausa(5 + Math.floor(Math.random() * 20) * intento);
    }
  }
}

/**
 * Books a turno in ONE transaction (S1, S2): recomputes availability for that
 * exact start, so only free slots can be booked; assigns the professional for
 * "cualquiera" with `elegirProfesional` (S4); stores `fin = inicio + duración`,
 * `ocupado_hasta = fin + margen` (S11) and the snapshot of `precio` and
 * `sena_monto` (S10). The exclusion constraint is the last line of defence
 * against a race and is translated to `HorarioOcupadoError`.
 */
export async function reservarTurno(
  db: Db,
  ctx: TenantContext,
  input: NuevaReserva,
): Promise<Turno> {
  assertUuid(input.servicioId, "servicioId");
  if (input.profesionalId !== "cualquiera") assertUuid(input.profesionalId, "profesionalId");
  return conReintentos(db, ctx, (tx) => reservarEnTx(tx, ctx, input));
}

// ---------------------------------------------------------------------------
// cancelarTurno / reprogramarTurno
// ---------------------------------------------------------------------------

/**
 * Locks and returns a still-active, not yet started turno of the active tenant.
 * `pendienteSena` also accepts a turno waiting for its seña (cancel yes, reschedule no).
 */
async function turnoCancelable(
  tx: Db,
  ctx: TenantContext,
  turnoId: string,
  ahora: Date,
  pendienteSena = false,
) {
  const [turno] = await tx
    .select()
    .from(schema.turno)
    .where(and(eq(schema.turno.id, turnoId), eq(schema.turno.negocioId, ctx.negocioId)))
    .for("update");
  if (!turno) throw new ReservaError("turno_no_encontrado", "El turno no existe");
  if (turno.estado === "cancelado") {
    throw new ReservaError("turno_ya_cancelado", "El turno ya está cancelado");
  }
  if (turno.estado !== "reservado" && !(pendienteSena && turno.estado === "pendiente_sena")) {
    throw new ReservaError("turno_no_cancelable", `El turno está ${turno.estado}`);
  }
  if (turno.inicio.getTime() <= ahora.getTime()) {
    throw new ReservaError("turno_pasado", "El turno ya empezó o pasó");
  }
  return turno;
}

async function marcarCancelado(
  tx: Db,
  turno: Turno,
  ahora: Date,
  por: "cliente" | "negocio" | "reprogramacion",
): Promise<Turno> {
  const [fila] = await tx
    .update(schema.turno)
    .set({
      estado: "cancelado",
      canceladoAt: ahora,
      venceAt: null,
      // Fase 6: quién canceló y desde qué estado (el worker lo usa para la alerta al dueño).
      canceladoPor: por,
      canceladoEstadoPrevio: turno.estado,
    })
    .where(and(eq(schema.turno.id, turno.id), eq(schema.turno.estado, turno.estado)))
    .returning();
  if (!fila) throw new ReservaError("turno_ya_cancelado", "El turno ya está cancelado");
  return fila;
}

export type Pago = typeof schema.pago.$inferSelect;

/** Who cancels (Fase 4, S8): the negocio always refunds an approved seña, the cliente only inside the window. */
export type QuienCancela = "cliente" | "negocio";

export interface CancelacionTurno {
  turno: Turno;
  /**
   * Whether the seña is refundable: always for `quienCancela: "negocio"` (S8); for the
   * cliente, cancelled at least `reembolsable_hasta_horas` before the start (S10).
   */
  reembolsable: boolean;
  /** Pesos to refund: the snapshotted seña when refundable, otherwise 0. */
  reembolso: number;
  /**
   * The pago of the turno after the cancellation (null when it has none): an approved one
   * becomes `reembolso_pendiente` when refundable (a worker asks Mercado Pago for the
   * refund), a pending one of a pendiente_sena turno becomes `rechazado`.
   */
  pago: Pago | null;
}

/**
 * Cancels a reservado (or pendiente_sena) turno that has not started:
 * `estado = 'cancelado'`, `cancelado_at = ahora`, which frees the horario (the
 * exclusion constraint only covers active turnos). Reports whether the seña is
 * refundable: for `quienCancela: "cliente"` (default) according to the negocio's
 * `reembolsable_hasta_horas` (exactly N hours before counts); for `"negocio"` always
 * (S8: the client was not at fault). When the turno has an approved `pago` and the seña
 * is refundable, the pago moves to `reembolso_pendiente` in the same transaction.
 */
export async function cancelarTurno(
  db: Db,
  ctx: TenantContext,
  input: { turnoId: string; ahora: Date; quienCancela?: QuienCancela },
): Promise<CancelacionTurno> {
  assertUuid(input.turnoId, "turnoId");
  const ahora = validarInstante(input.ahora, "ahora");
  const quien = input.quienCancela ?? "cliente";
  if (quien !== "cliente" && quien !== "negocio") {
    throw new ReservaError("datos_invalidos", "quienCancela debe ser cliente o negocio");
  }
  try {
    return await cancelarEnTx(db, ctx, input.turnoId, ahora, quien);
  } catch (error) {
    throw traducirErrorReserva(error);
  }
}

function cancelarEnTx(
  db: Db,
  ctx: TenantContext,
  turnoId: string,
  ahora: Date,
  quien: QuienCancela,
): Promise<CancelacionTurno> {
  return withTenant(db, ctx, async (tx) => {
    const actual = await turnoCancelable(tx, ctx, turnoId, ahora, true);
    const [config] = await tx
      .select({ horas: schema.configTurnos.senaReembolsableHastaHoras })
      .from(schema.configTurnos)
      .where(eq(schema.configTurnos.negocioId, ctx.negocioId));
    const turno = await marcarCancelado(tx, actual, ahora, quien);
    // Every writer of pago locks the turno first (here: turnoCancelable), so the pago row
    // cannot change between this read and the update. (No FOR UPDATE: turnia_app's UPDATE
    // policy hides finished pagos, which a row lock would trip over.)
    // A turno can hold extra pagos born in refund (a second or wrong-amount payment, see
    // `confirmarPago`): the one a cancellation acts on is the live one (pendiente/aprobado),
    // else the first created.
    const pagosDelTurno = await tx
      .select()
      .from(schema.pago)
      .where(and(eq(schema.pago.turnoId, turno.id), eq(schema.pago.negocioId, ctx.negocioId)))
      .orderBy(asc(schema.pago.creadoAt), asc(schema.pago.id));
    const pagoActual =
      pagosDelTurno.find((p) => p.estado === "pendiente" || p.estado === "aprobado") ??
      pagosDelTurno[0];
    if (actual.estado === "pendiente_sena") {
      // Nothing was paid (or the payment has not been confirmed): the slot is released and the
      // payment attempt is closed. A late payment is refunded by `confirmarPago`.
      const pago =
        pagoActual?.estado === "pendiente"
          ? await actualizarPago(tx, pagoActual.id, { estado: "rechazado", actualizadoAt: ahora })
          : (pagoActual ?? null);
      return { turno, reembolsable: false, reembolso: 0, pago };
    }
    const enVentana = senaReembolsable({
      inicioTurno: actual.inicio.getTime(),
      canceladoEn: ahora.getTime(),
      ...(config ? { reembolsableHastaHoras: config.horas } : {}),
    });
    const reembolsable = quien === "negocio" || enVentana;
    let pago = pagoActual ?? null;
    if (pagoActual?.estado === "aprobado" && reembolsable) {
      pago = await actualizarPago(tx, pagoActual.id, {
        estado: "reembolso_pendiente",
        reembolsoMotivo: quien === "negocio" ? "cancelado_negocio" : "cancelado_cliente",
        reembolsoSolicitadoAt: ahora,
        actualizadoAt: ahora,
      });
    }
    return { turno, reembolsable, reembolso: reembolsable ? turno.senaMonto : 0, pago };
  });
}

async function actualizarPago(
  tx: Db,
  id: string,
  valores: Partial<typeof schema.pago.$inferInsert>,
): Promise<Pago> {
  const [fila] = await tx
    .update(schema.pago)
    .set(valores)
    .where(eq(schema.pago.id, id))
    .returning();
  if (!fila) throw new Error("el update del pago no devolvió la fila");
  return fila;
}

export interface ReprogramacionTurno {
  /** The original turno, now cancelado. */
  anterior: Turno;
  /** The new reservado turno. */
  nuevo: Turno;
}

/**
 * Reschedules atomically: cancels the original and books the new time in the
 * same transaction, so if the booking fails (occupied, not available…) nothing
 * changes and the original stays intact. The new turno keeps the SNAPSHOT of
 * `precio` and `sena_monto` of the original (the client agreed to that price;
 * a later price change of the servicio does not apply), the same servicio and
 * the same client data. The professional stays the same unless `profesionalId`
 * (an id or "cualquiera") is given. The original is cancelled first so the new
 * time may overlap its own old horario. This cancellation does not evaluate a
 * refund: the seña carries over to the new turno.
 */
export async function reprogramarTurno(
  db: Db,
  ctx: TenantContext,
  input: {
    turnoId: string;
    nuevoInicio: Date;
    profesionalId?: string | "cualquiera";
    ahora: Date;
  },
): Promise<ReprogramacionTurno> {
  assertUuid(input.turnoId, "turnoId");
  if (input.profesionalId !== undefined && input.profesionalId !== "cualquiera") {
    assertUuid(input.profesionalId, "profesionalId");
  }
  const ahora = validarInstante(input.ahora, "ahora");
  const nuevoInicio = validarInstante(input.nuevoInicio, "nuevoInicio");
  return conReintentos(db, ctx, async (tx) => {
    const actual = await turnoCancelable(tx, ctx, input.turnoId, ahora);
    const anterior = await marcarCancelado(tx, actual, ahora, "reprogramacion");
    const nuevo = await reservarEnTx(
      tx,
      ctx,
      {
        servicioId: actual.servicioId,
        profesionalId: input.profesionalId ?? actual.profesionalId,
        inicio: nuevoInicio,
        cliente: { nombre: actual.clienteNombre, telefono: actual.clienteTelefono },
        ...(actual.clienteId === null ? {} : { clienteId: actual.clienteId }),
        ahora,
      },
      { precio: actual.precio, senaMonto: actual.senaMonto },
    );
    // The seña carries over (see above): an approved pago follows the turno, so a later
    // cancellation of the new turno can still refund it.
    await tx
      .update(schema.pago)
      .set({ turnoId: nuevo.id, actualizadoAt: ahora })
      .where(
        and(
          eq(schema.pago.turnoId, anterior.id),
          eq(schema.pago.negocioId, ctx.negocioId),
          eq(schema.pago.estado, "aprobado"),
        ),
      );
    return { anterior, nuevo };
  });
}
