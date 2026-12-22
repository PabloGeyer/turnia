import {
  esperaReprocesoMs,
  puedeReintentarReembolso,
  RECONCILIACION_PLAZO_MS,
  REEMBOLSO_INTENTOS_MAXIMO,
} from "@turnia/core";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  conReintentos,
  type NuevaReserva,
  type Pago,
  reservarEnTx,
  type TenantContext,
  type Turno,
} from "./reservas.js";
import * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 4 (T2): pagos de seña con Mercado Pago.
 *
 * Dos contextos de base de datos:
 *   - `reservarConSena` corre como `turnia_app` bajo
 *     `withTenant` (un miembro del negocio activo; RLS aplica).
 *   - `confirmarPago`, `vencerPendientes`, `registrarReembolso`,
 *     `listarReembolsosPendientes` y los helpers de `webhook_evento` corren como
 *     `turnia_worker` (sin tenant: un webhook o el vencimiento cruzan negocios).
 *     Reciben un `db` conectado con un login que tiene `GRANT turnia_worker`.
 *
 * Concurrencia: TODO camino que escribe `pago` bloquea antes la fila del turno
 * (`FOR UPDATE`), y recién después la del pago. Un solo orden de locks, así
 * `confirmarPago`, `vencerPendientes` y `cancelarTurno` nunca se bloquean entre sí
 * en círculo. `vencerPendientes` usa `SKIP LOCKED`: lo que otro está procesando se
 * saltea (lo recoge la corrida siguiente).
 */

// ---------------------------------------------------------------------------
// Errores
// ---------------------------------------------------------------------------

export type PagoCodigo =
  | "datos_invalidos"
  | "pago_no_encontrado"
  /** The pago is not `pendiente` (e.g. the turno was cancelled/expired meanwhile). */
  | "pago_no_pendiente"
  /** `mp_payment_id` already belongs to another pago. */
  | "mp_payment_id_en_uso"
  /** `preferencia_id` was already set (or the id belongs to another pago). */
  | "preferencia_ya_registrada"
  /** The requested state change is not allowed from the current state. */
  | "transicion_invalida"
  | "error_base";

/** Expected failure of a payment operation. `codigo` is stable; `message` is Spanish and never carries SQL or client data. */
export class PagoError extends Error {
  constructor(
    readonly codigo: PagoCodigo,
    message: string,
  ) {
    super(message);
    this.name = "PagoError";
  }
}

function sqlstateDe(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === "string" ? code : undefined;
}

function constraintDe(error: unknown): string | undefined {
  const e = error as { constraint?: unknown; cause?: { constraint?: unknown } } | null;
  const c = e?.cause?.constraint ?? e?.constraint;
  return typeof c === "string" ? c : undefined;
}

/**
 * Maps a raw database error to a `PagoError` without leaking SQL, parameters or
 * identifiers (drizzle's "Failed query … params …" text carries ids and amounts):
 * a unique violation on `mp_payment_id` / `preferencia_id`, a guard rejecting a
 * transition (23514) or anything else (`error_base`). Domain errors pass through;
 * non-database errors (bugs) are returned untouched.
 */
export function traducirErrorPago(error: unknown): unknown {
  if (error instanceof PagoError) return error;
  const code = sqlstateDe(error);
  const constraint = constraintDe(error);
  if (code === "23505") {
    if (constraint === "pago_proveedor_payment_unique") {
      return new PagoError(
        "mp_payment_id_en_uso",
        "Ese pago de Mercado Pago ya está asociado a otro turno",
      );
    }
    if (constraint === "pago_proveedor_preferencia_unique") {
      return new PagoError("preferencia_ya_registrada", "Esa preferencia ya está en uso");
    }
  }
  if (code === "23514") {
    return new PagoError("transicion_invalida", "El estado del pago no admite ese cambio");
  }
  const message = error instanceof Error ? error.message : "";
  if ((code !== undefined && /^[0-9A-Z]{5}$/.test(code)) || message.startsWith("Failed query")) {
    return new PagoError("error_base", "No pudimos procesar el pago. Probá de nuevo.");
  }
  return error;
}

// ---------------------------------------------------------------------------
// Validación de entrada
// ---------------------------------------------------------------------------

/** Ids that come from Mercado Pago (payment, preference, refund, event): opaque but bounded and safe. */
const ID_EXTERNO = /^[A-Za-z0-9_-]{1,64}$/;

function validarIdExterno(valor: unknown, campo: string): string {
  if (typeof valor !== "string" || !ID_EXTERNO.test(valor)) {
    throw new PagoError("datos_invalidos", `${campo} no es un identificador válido`);
  }
  return valor;
}

function validarUuid(valor: unknown, campo: string): string {
  try {
    return assertUuid(valor as string, campo);
  } catch {
    throw new PagoError("datos_invalidos", `${campo} no es un identificador válido`);
  }
}

function validarAhora(valor: unknown): Date {
  if (!(valor instanceof Date) || Number.isNaN(valor.getTime())) {
    throw new PagoError("datos_invalidos", "ahora debe ser un instante válido");
  }
  return valor;
}

function validarMonto(valor: unknown): number {
  if (typeof valor !== "number" || !Number.isSafeInteger(valor) || valor <= 0) {
    throw new PagoError("datos_invalidos", "monto debe ser un entero positivo (pesos)");
  }
  return valor;
}

/** Seller user id of Mercado Pago: digits only. */
function validarUserIdMp(valor: unknown): string {
  if (typeof valor !== "string" || !/^[0-9]{1,20}$/.test(valor)) {
    throw new PagoError("datos_invalidos", "userId no es un identificador válido");
  }
  return valor;
}

const LINK_MAX = 2048;

/** A payment link: absolute https URL, no credentials, no whitespace, bounded (also enforced by `pago_link_check`). */
function validarLink(valor: unknown): string {
  if (typeof valor === "string" && valor.length > 0 && valor.length <= LINK_MAX) {
    try {
      const u = new URL(valor);
      if (u.protocol === "https:" && !u.username && !u.password && !/\s/.test(valor)) return valor;
    } catch {
      // falls through to the domain error
    }
  }
  throw new PagoError("datos_invalidos", "link no es una URL https válida");
}

const LIMITE_MAX = 1000;

function validarLimite(valor: unknown): number {
  if (typeof valor !== "number" || !Number.isInteger(valor) || valor < 1 || valor > LIMITE_MAX) {
    throw new PagoError("datos_invalidos", `limite debe ser un entero entre 1 y ${LIMITE_MAX}`);
  }
  return valor;
}

/** Short, harmless error code to store in `pago.ultimo_error` (never provider text, SQL or PII). */
export function sanitizarError(valor: unknown): string {
  const texto = typeof valor === "string" ? valor : "error";
  return texto.replace(/[^A-Za-z0-9_.: -]/g, "_").slice(0, 100) || "error";
}

/**
 * What `turnia_worker` may read of a turno (column-level GRANT in 0012): no `cliente_nombre`,
 * `cliente_telefono`, `precio`, `ocupado_hasta` or `created_at`. Queries by the worker must select
 * exactly these columns (never `select()` of the whole table, which fails with 42501).
 */
const columnasTurnoWorker = {
  id: schema.turno.id,
  negocioId: schema.turno.negocioId,
  profesionalId: schema.turno.profesionalId,
  servicioId: schema.turno.servicioId,
  inicio: schema.turno.inicio,
  fin: schema.turno.fin,
  estado: schema.turno.estado,
  senaMonto: schema.turno.senaMonto,
  venceAt: schema.turno.venceAt,
  canceladoAt: schema.turno.canceladoAt,
};

/** The turno as the worker sees it (no personal data of the client). */
export type TurnoPago = Pick<
  Turno,
  | "id"
  | "negocioId"
  | "profesionalId"
  | "servicioId"
  | "inicio"
  | "fin"
  | "estado"
  | "senaMonto"
  | "venceAt"
  | "canceladoAt"
>;

async function escribirPago(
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

// ---------------------------------------------------------------------------
// reservarConSena (turnia_app, withTenant)
// ---------------------------------------------------------------------------

export interface ReservaConSena {
  turno: Turno;
  /** The pending pago to charge; null when there is no seña to pay (the turno is a plain `reservado`). */
  pago: Pago | null;
}

/**
 * Like `reservarTurno` (same availability recheck, advisory locks per professional,
 * retries and domain errors) but, when the seña is > 0, inserts the turno as
 * `pendiente_sena` holding the horario until `vence_at = ahora + sena_plazo_pago_minutos`
 * (never later than the start), and creates the `pago` (`pendiente`, `monto` = the
 * `sena_monto` snapshot) in the same transaction. With seña 0 it behaves exactly like
 * `reservarTurno`: a `reservado` turno and no pago.
 */
export async function reservarConSena(
  db: Db,
  ctx: TenantContext,
  input: NuevaReserva,
): Promise<ReservaConSena> {
  assertUuid(input.servicioId, "servicioId");
  if (input.profesionalId !== "cualquiera") assertUuid(input.profesionalId, "profesionalId");
  return conReintentos(db, ctx, async (tx) => {
    const turno = await reservarEnTx(tx, ctx, input, undefined, { conSena: true });
    if (turno.estado !== "pendiente_sena") return { turno, pago: null };
    // Raw INSERT with an explicit column list: turnia_app's column-level INSERT grant covers only
    // (negocio_id, turno_id, monto); drizzle's `insert` would name every column (`DEFAULT`) and trip
    // the privilege check. The pago is born `pendiente` with no preferencia, link or error.
    const insertado = await tx.execute<{ id: string }>(
      sql`insert into pago (negocio_id, turno_id, monto)
          values (${ctx.negocioId}, ${turno.id}, ${turno.senaMonto})
          returning id`,
    );
    const pagoId = insertado.rows[0]?.id;
    if (!pagoId) throw new Error("el insert del pago no devolvió la fila");
    const [pago] = await tx.select().from(schema.pago).where(eq(schema.pago.id, pagoId));
    if (!pago) throw new Error("el pago insertado no se pudo leer");
    return { turno, pago };
  });
}

// ---------------------------------------------------------------------------
// Link de pago de la seña (T6, S1, S5)
// ---------------------------------------------------------------------------

/**
 * What the worker needs to create the Mercado Pago preference of a seña: amounts and plazo come
 * from the database (never from the job payload) and only the names the checkout title shows.
 * No data of the client.
 */
export interface PagoParaLink {
  pagoId: string;
  negocioId: string;
  turnoId: string;
  monto: number;
  estado: Pago["estado"];
  preferenciaId: string | null;
  link: string | null;
  /** Código corto cuando no se pudo crear el link (p. ej. `mp_no_conectado`), o null. */
  linkError: string | null;
  turnoEstado: Turno["estado"];
  venceAt: Date | null;
  negocioNombre: string;
  servicioNombre: string;
}

/** `turnia_worker`: reads a pago with its turno plazo and the negocio/servicio names; null when it does not exist. */
export async function leerPagoParaLink(db: Db, pagoId: string): Promise<PagoParaLink | null> {
  const id = validarUuid(pagoId, "pagoId");
  try {
    const [f] = await db
      .select({
        pagoId: schema.pago.id,
        negocioId: schema.pago.negocioId,
        turnoId: schema.pago.turnoId,
        monto: schema.pago.monto,
        estado: schema.pago.estado,
        preferenciaId: schema.pago.preferenciaId,
        link: schema.pago.linkPago,
        linkError: schema.pago.linkError,
        turnoEstado: schema.turno.estado,
        venceAt: schema.turno.venceAt,
        negocioNombre: schema.negocio.nombre,
        servicioNombre: schema.servicio.nombre,
      })
      .from(schema.pago)
      .innerJoin(
        schema.turno,
        and(
          eq(schema.turno.id, schema.pago.turnoId),
          eq(schema.turno.negocioId, schema.pago.negocioId),
        ),
      )
      .innerJoin(schema.negocio, eq(schema.negocio.id, schema.pago.negocioId))
      .innerJoin(schema.servicio, eq(schema.servicio.id, schema.turno.servicioId))
      .where(eq(schema.pago.id, id));
    return f ?? null;
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

/**
 * Same lock order as every pago writer (the turno, then the pago), then `fn` decides under the
 * lock. For the worker (no tenant): the pago is found by id.
 */
async function conPagoBloqueado<T>(
  db: Db,
  pagoId: string,
  fn: (tx: Db, pago: Pago) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const [previo] = await tx
      .select({ turnoId: schema.pago.turnoId, negocioId: schema.pago.negocioId })
      .from(schema.pago)
      .where(eq(schema.pago.id, pagoId));
    if (!previo) throw new PagoError("pago_no_encontrado", "El pago no existe");
    await tx
      .select({ id: schema.turno.id })
      .from(schema.turno)
      .where(and(eq(schema.turno.id, previo.turnoId), eq(schema.turno.negocioId, previo.negocioId)))
      .for("update");
    const [pago] = await tx.select().from(schema.pago).where(eq(schema.pago.id, pagoId));
    if (!pago) throw new PagoError("pago_no_encontrado", "El pago no existe");
    return fn(tx, pago);
  });
}

/**
 * `turnia_worker`: stores the Mercado Pago preference and its payment URL on a still-pending pago
 * (the only writer of `link_pago`: whoever can read the tokens creates the link). Set once:
 * repeating the same preference and link is a no-op; a different preference is
 * `preferencia_ya_registrada`; a pago that is no longer `pendiente` is `pago_no_pendiente`. Clears
 * a previous `link_error`.
 */
export async function registrarLinkDePago(
  db: Db,
  input: { pagoId: string; preferenciaId: string; link: string; ahora: Date },
): Promise<Pago> {
  const pagoId = validarUuid(input.pagoId, "pagoId");
  const preferenciaId = validarIdExterno(input.preferenciaId, "preferenciaId");
  const link = validarLink(input.link);
  const ahora = validarAhora(input.ahora);
  try {
    return await conPagoBloqueado(db, pagoId, async (tx, pago) => {
      if (pago.preferenciaId === preferenciaId && pago.linkPago === link) return pago;
      if (pago.preferenciaId !== null || pago.linkPago !== null) {
        throw new PagoError("preferencia_ya_registrada", "El pago ya tiene una preferencia");
      }
      if (pago.estado !== "pendiente") {
        throw new PagoError("pago_no_pendiente", "El pago ya no está pendiente");
      }
      return escribirPago(tx, pagoId, {
        preferenciaId,
        linkPago: link,
        linkError: null,
        actualizadoAt: ahora,
      });
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

/**
 * `turnia_worker`: records why a pending pago has no payment link (`mp_no_conectado`, a permanent
 * provider error…) so the panel can say it; the turno keeps following its normal expiry. A pago that
 * already has a link or is no longer pending is returned untouched. `codigo` is sanitized and capped at 100 characters.
 */
export async function marcarLinkNoDisponible(
  db: Db,
  input: { pagoId: string; codigo: string; ahora: Date },
): Promise<Pago> {
  const pagoId = validarUuid(input.pagoId, "pagoId");
  const ahora = validarAhora(input.ahora);
  const codigo = sanitizarError(input.codigo);
  try {
    return await conPagoBloqueado(db, pagoId, async (tx, pago) => {
      if (pago.estado !== "pendiente" || pago.linkPago !== null) return pago;
      if (pago.linkError === codigo) return pago;
      return escribirPago(tx, pagoId, { linkError: codigo, actualizadoAt: ahora });
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

export interface LinkSena {
  /** Estado del pago de la seña. */
  estado: Pago["estado"];
  /** URL de Mercado Pago, o null mientras no exista. */
  link: string | null;
  /** Código corto cuando no se pudo crear (p. ej. `mp_no_conectado`), o null. */
  linkError: string | null;
}

/**
 * `turnia_app`: the seña of a turno as a member of the active negocio sees it (the live pago —
 * pendiente/aprobado — first, else the latest). null when the turno has no pago in this negocio.
 */
export async function obtenerLinkSena(
  db: Db,
  ctx: TenantContext,
  turnoId: string,
): Promise<LinkSena | null> {
  const id = assertUuid(turnoId, "turnoId");
  return withTenant(db, ctx, async (tx) => {
    const [f] = await tx
      .select({
        estado: schema.pago.estado,
        link: schema.pago.linkPago,
        linkError: schema.pago.linkError,
      })
      .from(schema.pago)
      .where(and(eq(schema.pago.turnoId, id), eq(schema.pago.negocioId, ctx.negocioId)))
      .orderBy(
        sql`(${schema.pago.estado} IN ('pendiente', 'aprobado')) DESC`,
        desc(schema.pago.creadoAt),
        desc(schema.pago.id),
      )
      .limit(1);
    return f ?? null;
  });
}

// ---------------------------------------------------------------------------
// confirmarPago (turnia_worker)
// ---------------------------------------------------------------------------

export type ResultadoConfirmacion =
  /** Approved in time: pago `aprobado` and turno `reservado`. */
  | "confirmado"
  /** Approved after the plazo (or after the turno was cancelled): the horario is free, the pago waits for its refund. */
  | "tardio"
  /** The same payment was already processed: nothing changed. */
  | "ya_procesado"
  /**
   * The turno already has ANOTHER payment: this one is stored as its own pago, born
   * `reembolso_pendiente` with motivo `pago_duplicado` (the original pago and the turno are untouched).
   */
  | "pago_distinto"
  /**
   * The paid amount differs from the seña: stored as its own pago born `reembolso_pendiente` with
   * motivo `monto_distinto`; the turno and its pending pago stay as they were (the turno keeps waiting
   * for the right payment until it expires).
   */
  | "monto_invalido";

export interface ConfirmacionPago {
  resultado: ResultadoConfirmacion;
  /** The pago this payment ended up in (for `pago_distinto` / `monto_invalido`: the new refund pago). */
  pago: Pago;
  turno: TurnoPago;
}

export type EntradaConfirmarPago = {
  negocioId: string;
  /** Mercado Pago payment id, already verified against the MP API by the caller. */
  mpPaymentId: string;
  /** Pesos actually paid, as reported by MP. */
  monto: number;
  /** Current instant, injected. */
  ahora: Date;
} & (
  | { turnoId: string; preferenciaId?: undefined }
  | { preferenciaId: string; turnoId?: undefined }
);

/**
 * Applies an approved payment (idempotent per `mp_payment_id`; webhooks are delivered more than
 * once). Under a lock on the turno:
 *  - a pago already has this `mp_payment_id` → `ya_procesado`, no writes (another turno →
 *    `mp_payment_id_en_uso`);
 *  - the turno has no pago still waiting for a payment (its pago already holds ANOTHER payment) →
 *    `pago_distinto`: this payment is stored as its own pago, born `reembolso_pendiente` with motivo
 *    `pago_duplicado`;
 *  - the amount differs from the seña → `monto_invalido`: stored the same way with motivo
 *    `monto_distinto`; the turno keeps waiting (its pending pago is untouched);
 *  - turno `pendiente_sena` and `ahora < vence_at` → pago `aprobado` + turno `reservado`;
 *  - otherwise (the plazo is over — `ahora >= vence_at` — or the turno was cancelled or
 *    expired) → pago `aprobado` then `reembolso_pendiente` (`pago_tardio`); an expired but
 *    not yet swept turno is cancelled here, so the final state never depends on whether
 *    `vencerPendientes` ran first.
 * The money is always accounted for: a payment is either a confirmed seña or a refund due.
 */
export async function confirmarPago(
  db: Db,
  input: EntradaConfirmarPago,
): Promise<ConfirmacionPago> {
  const negocioId = validarUuid(input.negocioId, "negocioId");
  const mpPaymentId = validarIdExterno(input.mpPaymentId, "mpPaymentId");
  const monto = validarMonto(input.monto);
  const ahora = validarAhora(input.ahora);
  const porTurno = input.turnoId !== undefined;
  if (porTurno === (input.preferenciaId !== undefined)) {
    throw new PagoError("datos_invalidos", "Indicá turnoId o preferenciaId (uno solo)");
  }
  const filtro = porTurno
    ? eq(schema.pago.turnoId, validarUuid(input.turnoId, "turnoId"))
    : eq(schema.pago.preferenciaId, validarIdExterno(input.preferenciaId, "preferenciaId"));

  try {
    return await db.transaction(async (tx): Promise<ConfirmacionPago> => {
      // 1. Find the turno (unlocked read), 2. lock it, 3. re-read and lock its pagos.
      const [previo] = await tx
        .select({ turnoId: schema.pago.turnoId })
        .from(schema.pago)
        .where(and(eq(schema.pago.negocioId, negocioId), filtro))
        .limit(1);
      if (!previo) throw new PagoError("pago_no_encontrado", "No hay un pago para ese turno");
      const [turno] = await tx
        .select(columnasTurnoWorker)
        .from(schema.turno)
        .where(and(eq(schema.turno.id, previo.turnoId), eq(schema.turno.negocioId, negocioId)))
        .for("update");
      if (!turno) throw new PagoError("pago_no_encontrado", "No hay un pago para ese turno");

      // Idempotency: this payment already has its pago (the turno lock serializes the writers).
      const [yaRegistrado] = await tx
        .select()
        .from(schema.pago)
        .where(
          and(eq(schema.pago.proveedor, "mercadopago"), eq(schema.pago.mpPaymentId, mpPaymentId)),
        );
      if (yaRegistrado) {
        if (yaRegistrado.turnoId !== turno.id || yaRegistrado.negocioId !== negocioId) {
          throw new PagoError(
            "mp_payment_id_en_uso",
            "Ese pago de Mercado Pago ya está asociado a otro turno",
          );
        }
        return { resultado: "ya_procesado", pago: yaRegistrado, turno };
      }

      // The pago waiting for a payment: the live one first (pendiente/aprobado), then the rest.
      const pagos = await tx
        .select()
        .from(schema.pago)
        .where(and(eq(schema.pago.turnoId, turno.id), eq(schema.pago.negocioId, negocioId)))
        .orderBy(
          sql`(${schema.pago.estado} IN ('pendiente', 'aprobado')) DESC`,
          asc(schema.pago.creadoAt),
          asc(schema.pago.id),
        )
        .for("update");
      const pago = pagos.find(
        (p) => p.mpPaymentId === null && (porTurno || p.preferenciaId === input.preferenciaId),
      );

      if (!pago || monto !== pago.monto) {
        // Money that cannot be the seña of this turno: keep it as its own pago, already refundable.
        const motivo = pago ? "monto_distinto" : "pago_duplicado";
        const extra = await guardarPagoAReembolsar(tx, {
          negocioId,
          turnoId: turno.id,
          monto,
          mpPaymentId,
          motivo,
          ahora,
        });
        return {
          resultado: pago ? "monto_invalido" : "pago_distinto",
          pago: extra,
          turno,
        };
      }

      const aprobado = await escribirPago(tx, pago.id, {
        estado: "aprobado",
        mpPaymentId,
        aprobadoAt: ahora,
        actualizadoAt: ahora,
        ultimoError: null,
      });

      if (turno.estado === "pendiente_sena" && turno.venceAt && ahora < turno.venceAt) {
        const [reservado] = await tx
          .update(schema.turno)
          .set({ estado: "reservado", venceAt: null })
          .where(and(eq(schema.turno.id, turno.id), eq(schema.turno.estado, "pendiente_sena")))
          .returning(columnasTurnoWorker);
        if (!reservado) throw new Error("el update del turno no devolvió la fila");
        return { resultado: "confirmado", pago: aprobado, turno: reservado };
      }
      if (turno.estado !== "pendiente_sena" && turno.estado !== "cancelado") {
        // Active turno (reservado/completado/ausente) whose pago was still pending: just record it.
        return { resultado: "confirmado", pago: aprobado, turno };
      }

      // Late payment: the plazo is over or the turno is already cancelled.
      let liberado: TurnoPago = turno;
      if (turno.estado === "pendiente_sena") {
        const [cancelado] = await tx
          .update(schema.turno)
          .set({ estado: "cancelado", canceladoAt: ahora, venceAt: null })
          .where(and(eq(schema.turno.id, turno.id), eq(schema.turno.estado, "pendiente_sena")))
          .returning(columnasTurnoWorker);
        if (!cancelado) throw new Error("el update del turno no devolvió la fila");
        liberado = cancelado;
      }
      const aReembolsar = await escribirPago(tx, pago.id, {
        estado: "reembolso_pendiente",
        reembolsoMotivo: "pago_tardio",
        reembolsoSolicitadoAt: ahora,
        actualizadoAt: ahora,
      });
      return { resultado: "tardio", pago: aReembolsar, turno: liberado };
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

/**
 * Inserts a payment that cannot be the seña (a second payment, a wrong amount) already as
 * `reembolso_pendiente`. Raw INSERT with an explicit column list: turnia_worker's column-level
 * INSERT grant covers exactly these columns, and drizzle's `insert` would name every column
 * (`DEFAULT`) and trip the privilege check.
 */
async function guardarPagoAReembolsar(
  tx: Db,
  v: {
    negocioId: string;
    turnoId: string;
    monto: number;
    mpPaymentId: string;
    motivo: "pago_duplicado" | "monto_distinto";
    ahora: Date;
  },
): Promise<Pago> {
  const ahoraIso = v.ahora.toISOString();
  const resultado = await tx.execute<{ id: string }>(
    sql`insert into pago (negocio_id, turno_id, monto, estado, mp_payment_id, aprobado_at,
                          reembolso_motivo, reembolso_solicitado_at, actualizado_at)
        values (${v.negocioId}, ${v.turnoId}, ${v.monto}, 'reembolso_pendiente', ${v.mpPaymentId},
                ${ahoraIso}::timestamptz, ${v.motivo}, ${ahoraIso}::timestamptz, ${ahoraIso}::timestamptz)
        returning id`,
  );
  const id = resultado.rows[0]?.id;
  if (!id) throw new Error("el insert del pago no devolvió la fila");
  const [fila] = await tx.select().from(schema.pago).where(eq(schema.pago.id, id));
  if (!fila) throw new Error("el pago insertado no se pudo leer");
  return fila;
}

// ---------------------------------------------------------------------------
// vencerPendientes (turnia_worker)
// ---------------------------------------------------------------------------

export interface TurnoVencido {
  turnoId: string;
  negocioId: string;
}

/**
 * Cancels the turnos `pendiente_sena` whose `vence_at <= ahora` (the horario is free again)
 * and rejects their still-pending pagos, up to `limite` turnos in ONE transaction, oldest
 * first. Safe to run concurrently: rows locked by another run, a `confirmarPago` or a
 * `cancelarTurno` are skipped (`FOR UPDATE SKIP LOCKED`); `hayMas` says the batch was full,
 * so the caller should run again.
 */
export async function vencerPendientes(
  db: Db,
  input: { ahora: Date; limite: number },
): Promise<{ vencidos: TurnoVencido[]; hayMas: boolean }> {
  const ahora = validarAhora(input.ahora);
  const limite = validarLimite(input.limite);
  try {
    return await db.transaction(async (tx) => {
      const filas = await tx
        .select({ id: schema.turno.id, negocioId: schema.turno.negocioId })
        .from(schema.turno)
        .where(and(eq(schema.turno.estado, "pendiente_sena"), lte(schema.turno.venceAt, ahora)))
        .orderBy(asc(schema.turno.venceAt), asc(schema.turno.id))
        .limit(limite)
        .for("update", { skipLocked: true });
      if (filas.length === 0) return { vencidos: [], hayMas: false };
      const ids = filas.map((f) => f.id);
      await tx
        .update(schema.turno)
        .set({ estado: "cancelado", canceladoAt: ahora, venceAt: null })
        .where(and(inArray(schema.turno.id, ids), eq(schema.turno.estado, "pendiente_sena")));
      await tx
        .update(schema.pago)
        .set({ estado: "rechazado", actualizadoAt: ahora })
        .where(and(inArray(schema.pago.turnoId, ids), eq(schema.pago.estado, "pendiente")));
      return {
        vencidos: filas.map((f) => ({ turnoId: f.id, negocioId: f.negocioId })),
        hayMas: filas.length === limite,
      };
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

// ---------------------------------------------------------------------------
// Reembolsos (turnia_worker)
// ---------------------------------------------------------------------------

/** Pagos waiting for their refund request to Mercado Pago, oldest first. */
export async function listarReembolsosPendientes(
  db: Db,
  input: { limite: number },
): Promise<Pago[]> {
  const limite = validarLimite(input.limite);
  try {
    return await db
      .select()
      .from(schema.pago)
      .where(eq(schema.pago.estado, "reembolso_pendiente"))
      .orderBy(asc(schema.pago.reembolsoSolicitadoAt), asc(schema.pago.id))
      .limit(limite);
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

export interface ReembolsoRegistrado {
  pago: Pago;
  cambio: boolean;
  /** The pago is `reembolso_fallido` with every automatic retry spent: needs a human (reported, never retried). */
  agotado: boolean;
}

export type ResultadoReembolso =
  | { estado: "reembolsado"; reembolsoId: string }
  /** `error` is a short code ("mp_rechazado", "timeout"…); it is sanitized and capped at 100 characters. */
  | {
      estado: "reembolso_fallido";
      error: string;
      /**
       * Mercado Pago definitively rejected the refund (not a network, rate-limit or timeout error):
       * counts in `reembolso_rechazos`, which rotates the idempotency key of the next attempt.
       */
      definitivo?: boolean;
    };

/**
 * Records the outcome of the refund request: `reembolso_pendiente → reembolsado |
 * reembolso_fallido` (a failed refund can still end `reembolsado`). Each outcome recorded
 * from `reembolso_pendiente` is one attempt (`reembolso_intentos + 1`); after
 * `REEMBOLSO_INTENTOS_MAXIMO` failures `agotado` is true and `reintentarReembolsosFallidos`
 * leaves it alone. Idempotent: reporting the state the pago already has changes nothing
 * (`cambio: false`, no extra attempt); any other transition out of a final or unrelated state
 * is `transicion_invalida`.
 */
export async function registrarReembolso(
  db: Db,
  input: { pagoId: string; resultado: ResultadoReembolso; ahora: Date },
): Promise<ReembolsoRegistrado> {
  const pagoId = validarUuid(input.pagoId, "pagoId");
  const ahora = validarAhora(input.ahora);
  const r = input.resultado;
  if (r?.estado !== "reembolsado" && r?.estado !== "reembolso_fallido") {
    throw new PagoError("datos_invalidos", "resultado del reembolso inválido");
  }
  const reembolsoId =
    r.estado === "reembolsado" ? validarIdExterno(r.reembolsoId, "reembolsoId") : null;
  try {
    return await db.transaction(async (tx) => {
      // Lock the turno first (single lock order), then the pago.
      const [previo] = await tx
        .select({ turnoId: schema.pago.turnoId, negocioId: schema.pago.negocioId })
        .from(schema.pago)
        .where(eq(schema.pago.id, pagoId));
      if (!previo) throw new PagoError("pago_no_encontrado", "El pago no existe");
      await tx
        .select({ id: schema.turno.id })
        .from(schema.turno)
        .where(
          and(eq(schema.turno.id, previo.turnoId), eq(schema.turno.negocioId, previo.negocioId)),
        )
        .for("update");
      const [pago] = await tx
        .select()
        .from(schema.pago)
        .where(eq(schema.pago.id, pagoId))
        .for("update");
      if (!pago) throw new PagoError("pago_no_encontrado", "El pago no existe");
      if (pago.estado === r.estado) return { pago, cambio: false, agotado: estaAgotado(pago) };
      const permitido =
        (pago.estado === "reembolso_pendiente" &&
          (r.estado === "reembolsado" || r.estado === "reembolso_fallido")) ||
        (pago.estado === "reembolso_fallido" && r.estado === "reembolsado");
      if (!permitido) {
        throw new PagoError("transicion_invalida", "El estado del pago no admite ese cambio");
      }
      // One attempt = one outcome recorded from reembolso_pendiente (fallido → reembolsado is not a new one).
      const reembolsoIntentos =
        pago.estado === "reembolso_pendiente" ? pago.reembolsoIntentos + 1 : pago.reembolsoIntentos;
      const actualizado = await escribirPago(
        tx,
        pagoId,
        r.estado === "reembolsado"
          ? {
              estado: "reembolsado",
              reembolsoId,
              reembolsadoAt: ahora,
              reembolsoIntentos,
              ultimoError: null,
              actualizadoAt: ahora,
            }
          : {
              estado: "reembolso_fallido",
              reembolsoIntentos,
              // Only a definite rejection rotates the idempotency key; a transient failure (network,
              // rate limit, timeout) must retry with the same key so MP cannot refund twice.
              reembolsoRechazos:
                pago.reembolsoRechazos +
                (pago.estado === "reembolso_pendiente" && r.definitivo ? 1 : 0),
              ultimoError: sanitizarError(r.error),
              actualizadoAt: ahora,
            },
      );
      return { pago: actualizado, cambio: true, agotado: estaAgotado(actualizado) };
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

function estaAgotado(pago: Pago): boolean {
  return pago.estado === "reembolso_fallido" && !puedeReintentarReembolso(pago.reembolsoIntentos);
}

/**
 * Retries failed refunds: every `reembolso_fallido` with fewer than `REEMBOLSO_INTENTOS_MAXIMO`
 * attempts goes back to `reembolso_pendiente` (up to `limite`, oldest first) so the worker asks
 * Mercado Pago again; call it on a schedule. The ones that spent every attempt stay
 * `reembolso_fallido` and come back in `agotados` (up to `limite`) to be reported — they are never
 * retried automatically again. Rows whose turno another transaction holds are skipped (next run).
 */
export async function reintentarReembolsosFallidos(
  db: Db,
  input: { ahora: Date; limite: number },
): Promise<{ reintentados: Pago[]; agotados: Pago[] }> {
  const ahora = validarAhora(input.ahora);
  const limite = validarLimite(input.limite);
  try {
    return await db.transaction(async (tx) => {
      const candidatos = await tx
        .select({ id: schema.pago.id, turnoId: schema.pago.turnoId })
        .from(schema.pago)
        .where(
          and(
            eq(schema.pago.estado, "reembolso_fallido"),
            lt(schema.pago.reembolsoIntentos, REEMBOLSO_INTENTOS_MAXIMO),
          ),
        )
        .orderBy(asc(schema.pago.actualizadoAt), asc(schema.pago.id))
        .limit(limite);
      let reintentados: Pago[] = [];
      if (candidatos.length > 0) {
        // Same lock order as everywhere else: the turnos (by id), then the pagos.
        const turnos = await tx
          .select({ id: schema.turno.id })
          .from(schema.turno)
          .where(inArray(schema.turno.id, [...new Set(candidatos.map((c) => c.turnoId))]))
          .orderBy(asc(schema.turno.id))
          .for("update", { skipLocked: true });
        const bloqueados = new Set(turnos.map((t) => t.id));
        const ids = candidatos.filter((c) => bloqueados.has(c.turnoId)).map((c) => c.id);
        if (ids.length > 0) {
          reintentados = await tx
            .update(schema.pago)
            .set({ estado: "reembolso_pendiente", actualizadoAt: ahora })
            .where(
              and(
                inArray(schema.pago.id, ids),
                eq(schema.pago.estado, "reembolso_fallido"),
                lt(schema.pago.reembolsoIntentos, REEMBOLSO_INTENTOS_MAXIMO),
              ),
            )
            .returning();
        }
      }
      const agotados = await tx
        .select()
        .from(schema.pago)
        .where(
          and(
            eq(schema.pago.estado, "reembolso_fallido"),
            sql`${schema.pago.reembolsoIntentos} >= ${REEMBOLSO_INTENTOS_MAXIMO}`,
          ),
        )
        .orderBy(asc(schema.pago.actualizadoAt), asc(schema.pago.id))
        .limit(limite);
      return { reintentados, agotados };
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

// ---------------------------------------------------------------------------
// Links de pago que faltan (turnia_worker)
// ---------------------------------------------------------------------------

/**
 * Pagos `pendiente` that still have neither link nor error, whose turno is `pendiente_sena` with
 * time left and that were created at least `minAntiguedadMs` ago (the job enqueued by the web app
 * normally finishes sooner; this finds the ones whose enqueue was lost, e.g. Redis down). Oldest
 * first, up to `limite`. The caller enqueues `crear-link-sena` with the stable jobId of the pago, so
 * a pago that already has a job in the queue collapses instead of duplicating.
 */
export async function listarPagosSinLink(
  db: Db,
  input: { ahora: Date; limite: number; minAntiguedadMs: number },
): Promise<{ pagoId: string; negocioId: string }[]> {
  const ahora = validarAhora(input.ahora);
  const limite = validarLimite(input.limite);
  if (!Number.isSafeInteger(input.minAntiguedadMs) || input.minAntiguedadMs < 0) {
    throw new PagoError("datos_invalidos", "minAntiguedadMs debe ser un entero no negativo");
  }
  const hasta = new Date(ahora.getTime() - input.minAntiguedadMs);
  try {
    return await db
      .select({ pagoId: schema.pago.id, negocioId: schema.pago.negocioId })
      .from(schema.pago)
      .innerJoin(
        schema.turno,
        and(
          eq(schema.turno.id, schema.pago.turnoId),
          eq(schema.turno.negocioId, schema.pago.negocioId),
        ),
      )
      .where(
        and(
          eq(schema.pago.estado, "pendiente"),
          isNull(schema.pago.linkPago),
          isNull(schema.pago.linkError),
          eq(schema.turno.estado, "pendiente_sena"),
          gt(schema.turno.venceAt, ahora),
          lte(schema.pago.creadoAt, hasta),
        ),
      )
      .orderBy(asc(schema.pago.creadoAt), asc(schema.pago.id))
      .limit(limite);
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

// ---------------------------------------------------------------------------
// webhook_evento (turnia_worker): idempotencia de las entregas
// ---------------------------------------------------------------------------

export interface EventoWebhook {
  /** First time this event is seen. */
  nuevo: boolean;
  /** Already fully processed (only meaningful when `nuevo` is false). */
  procesado: boolean;
  /**
   * Which pass this delivery belongs to: 0 for the first one; a redelivery of a `fallido` event
   * (retries exhausted, never closed) starts the next pass (1, 2…), so its job is not collapsed
   * with the failed one in the queue. A redelivery of an event still in progress keeps the
   * current number (the queue collapses the duplicate).
   */
  intento: number;
}

/**
 * Registers a webhook delivery (`UNIQUE(proveedor, evento_id)`) with the ids needed to process it
 * again later without MP (`paymentId`, seller `userId`). A repeated delivery returns `nuevo: false`:
 * when `procesado` is true the caller can ack and skip; otherwise it must (re)enqueue with the
 * returned `intento`. A `fallido` event (retries exhausted) is NEVER final: its redelivery starts
 * the next pass and pushes the reconciliation backoff forward — `confirmarPago` is idempotent, so
 * reprocessing is safe.
 */
export async function registrarWebhookEvento(
  db: Db,
  input: {
    proveedor: "mercadopago";
    eventoId: string;
    paymentId?: string;
    userId?: string | null;
    ahora: Date;
  },
): Promise<EventoWebhook> {
  if (input.proveedor !== "mercadopago") {
    throw new PagoError("datos_invalidos", "proveedor no soportado");
  }
  const eventoId = validarIdExterno(input.eventoId, "eventoId");
  const paymentId =
    input.paymentId === undefined ? null : validarIdExterno(input.paymentId, "paymentId");
  const userId = input.userId == null ? null : validarUserIdMp(input.userId);
  const ahora = validarAhora(input.ahora);
  try {
    return await db.transaction(async (tx) => {
      const [nuevo] = await tx
        .insert(schema.webhookEvento)
        .values({
          proveedor: input.proveedor,
          eventoId,
          recibidoAt: ahora,
          paymentId,
          mpUserId: userId,
        })
        .onConflictDoNothing()
        .returning({ id: schema.webhookEvento.id });
      if (nuevo) return { nuevo: true, procesado: false, intento: 0 };
      const [existente] = await tx
        .select({
          procesadoAt: schema.webhookEvento.procesadoAt,
          fallidoAt: schema.webhookEvento.fallidoAt,
          intentos: schema.webhookEvento.reprocesoIntentos,
        })
        .from(schema.webhookEvento)
        .where(
          and(
            eq(schema.webhookEvento.proveedor, input.proveedor),
            eq(schema.webhookEvento.eventoId, eventoId),
          ),
        )
        .for("update");
      if (!existente) throw new Error("el evento desapareció");
      if (existente.procesadoAt != null) {
        return { nuevo: false, procesado: true, intento: existente.intentos };
      }
      if (existente.fallidoAt == null) {
        return { nuevo: false, procesado: false, intento: existente.intentos };
      }
      const intento = existente.intentos + 1;
      await tx
        .update(schema.webhookEvento)
        .set({
          reprocesoIntentos: intento,
          reprocesoProximoAt: new Date(ahora.getTime() + esperaReprocesoMs(intento)),
        })
        .where(
          and(
            eq(schema.webhookEvento.proveedor, input.proveedor),
            eq(schema.webhookEvento.eventoId, eventoId),
          ),
        );
      return { nuevo: false, procesado: false, intento };
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

/**
 * Marks a webhook delivery as processed with a short result code (e.g. "confirmado"). Idempotent.
 * A previously `fallido` event stops being so.
 */
export async function cerrarWebhookEvento(
  db: Db,
  input: { proveedor: "mercadopago"; eventoId: string; resultado: string; ahora: Date },
): Promise<void> {
  if (input.proveedor !== "mercadopago") {
    throw new PagoError("datos_invalidos", "proveedor no soportado");
  }
  const eventoId = validarIdExterno(input.eventoId, "eventoId");
  const ahora = validarAhora(input.ahora);
  try {
    const filas = await db
      .update(schema.webhookEvento)
      .set({
        procesadoAt: ahora,
        resultado: sanitizarError(input.resultado),
        fallidoAt: null,
        reprocesoProximoAt: null,
      })
      .where(
        and(
          eq(schema.webhookEvento.proveedor, input.proveedor),
          eq(schema.webhookEvento.eventoId, eventoId),
        ),
      )
      .returning({ id: schema.webhookEvento.id });
    if (filas.length === 0) throw new PagoError("pago_no_encontrado", "El evento no existe");
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

/**
 * The retries of an event are exhausted (MP unreachable, database down…) but it was NOT handled:
 * the client may have paid. It stays `fallido` — never `procesado` — with the code in `resultado`
 * and the next reconciliation pass scheduled with backoff (`esperaReprocesoMs`). A no-op for an
 * event that was meanwhile processed.
 */
export async function marcarWebhookFallido(
  db: Db,
  input: { proveedor: "mercadopago"; eventoId: string; resultado: string; ahora: Date },
): Promise<void> {
  if (input.proveedor !== "mercadopago") {
    throw new PagoError("datos_invalidos", "proveedor no soportado");
  }
  const eventoId = validarIdExterno(input.eventoId, "eventoId");
  const ahora = validarAhora(input.ahora);
  try {
    await db.transaction(async (tx) => {
      const [e] = await tx
        .select({
          procesadoAt: schema.webhookEvento.procesadoAt,
          intentos: schema.webhookEvento.reprocesoIntentos,
        })
        .from(schema.webhookEvento)
        .where(
          and(
            eq(schema.webhookEvento.proveedor, input.proveedor),
            eq(schema.webhookEvento.eventoId, eventoId),
          ),
        )
        .for("update");
      if (!e) throw new PagoError("pago_no_encontrado", "El evento no existe");
      if (e.procesadoAt != null) return;
      await tx
        .update(schema.webhookEvento)
        .set({
          fallidoAt: ahora,
          resultado: sanitizarError(input.resultado),
          reprocesoProximoAt: new Date(ahora.getTime() + esperaReprocesoMs(e.intentos)),
        })
        .where(
          and(
            eq(schema.webhookEvento.proveedor, input.proveedor),
            eq(schema.webhookEvento.eventoId, eventoId),
          ),
        );
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

export interface WebhookAReprocesar {
  eventoId: string;
  paymentId: string;
  userId: string | null;
  /** Pass number (≥ 1): the jobId of the queue must differ from the failed one. */
  intento: number;
}

/**
 * One reconciliation pass over the `fallido` events (S3). Returns the ones due (`reproceso_proximo_at`
 * reached, received less than 72 h ago, with a `payment_id`), up to `limite`, and reschedules each
 * one with the next backoff right away — it is a lease: if the caller dies before enqueueing, the
 * event is simply tried again at the new time; it only stops being `fallido` when a job closes it.
 * Events older than 72 h are abandoned: returned ONCE in `abandonados` (the alert) and never
 * reprocessed by this pass again (a redelivery from MP still can). Concurrent callers never get
 * the same event (`FOR UPDATE SKIP LOCKED`).
 */
export async function reclamarWebhooksFallidos(
  db: Db,
  input: { ahora: Date; limite: number },
): Promise<{ reprocesar: WebhookAReprocesar[]; abandonados: string[] }> {
  const ahora = validarAhora(input.ahora);
  const limite = validarLimite(input.limite);
  const desde = new Date(ahora.getTime() - RECONCILIACION_PLAZO_MS);
  const pendiente = and(
    isNotNull(schema.webhookEvento.fallidoAt),
    isNull(schema.webhookEvento.procesadoAt),
    isNull(schema.webhookEvento.abandonadoAt),
  );
  try {
    return await db.transaction(async (tx) => {
      const abandonados = await tx
        .update(schema.webhookEvento)
        .set({ abandonadoAt: ahora })
        .where(and(pendiente, lte(schema.webhookEvento.recibidoAt, desde)))
        .returning({ eventoId: schema.webhookEvento.eventoId });
      const due = await tx
        .select({
          id: schema.webhookEvento.id,
          eventoId: schema.webhookEvento.eventoId,
          paymentId: schema.webhookEvento.paymentId,
          userId: schema.webhookEvento.mpUserId,
          intentos: schema.webhookEvento.reprocesoIntentos,
        })
        .from(schema.webhookEvento)
        .where(
          and(
            pendiente,
            gt(schema.webhookEvento.recibidoAt, desde),
            isNotNull(schema.webhookEvento.paymentId),
            lte(schema.webhookEvento.reprocesoProximoAt, ahora),
          ),
        )
        .orderBy(asc(schema.webhookEvento.reprocesoProximoAt), asc(schema.webhookEvento.id))
        .limit(limite)
        .for("update", { skipLocked: true });
      const reprocesar: WebhookAReprocesar[] = [];
      for (const e of due) {
        const intento = e.intentos + 1;
        await tx
          .update(schema.webhookEvento)
          .set({
            reprocesoIntentos: intento,
            reprocesoProximoAt: new Date(ahora.getTime() + esperaReprocesoMs(intento)),
          })
          .where(eq(schema.webhookEvento.id, e.id));
        reprocesar.push({
          eventoId: e.eventoId,
          paymentId: e.paymentId as string,
          userId: e.userId,
          intento,
        });
      }
      return { reprocesar, abandonados: abandonados.map((a) => a.eventoId) };
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}
