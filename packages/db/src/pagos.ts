import { and, asc, eq, inArray, lte } from "drizzle-orm";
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
 *   - `reservarConSena` y `registrarPreferencia` corren como `turnia_app` bajo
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
// reservarConSena / registrarPreferencia (turnia_app, withTenant)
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
    const [pago] = await tx
      .insert(schema.pago)
      .values({ negocioId: ctx.negocioId, turnoId: turno.id, monto: turno.senaMonto })
      .returning();
    if (!pago) throw new Error("el insert del pago no devolvió la fila");
    return { turno, pago };
  });
}

/**
 * Stores the Mercado Pago preference id of a still-pending pago (the link was created).
 * Set once: repeating the same id is a no-op; a different one is `preferencia_ya_registrada`.
 */
export async function registrarPreferencia(
  db: Db,
  ctx: TenantContext,
  input: { pagoId: string; preferenciaId: string; ahora: Date },
): Promise<Pago> {
  const pagoId = validarUuid(input.pagoId, "pagoId");
  const preferenciaId = validarIdExterno(input.preferenciaId, "preferenciaId");
  const ahora = validarAhora(input.ahora);
  try {
    return await withTenant(db, ctx, async (tx) => {
      // Same lock order as everywhere else: the turno, then the pago.
      const [previo] = await tx
        .select({ turnoId: schema.pago.turnoId })
        .from(schema.pago)
        .where(and(eq(schema.pago.id, pagoId), eq(schema.pago.negocioId, ctx.negocioId)));
      if (!previo) throw new PagoError("pago_no_encontrado", "El pago no existe");
      await tx
        .select({ id: schema.turno.id })
        .from(schema.turno)
        .where(and(eq(schema.turno.id, previo.turnoId), eq(schema.turno.negocioId, ctx.negocioId)))
        .for("update");
      // The turno lock above serializes every writer of its pago, so a plain read is enough
      // (turnia_app's UPDATE policy hides finished pagos from a row lock).
      const [pago] = await tx.select().from(schema.pago).where(eq(schema.pago.id, pagoId));
      if (!pago) throw new PagoError("pago_no_encontrado", "El pago no existe");
      if (pago.preferenciaId === preferenciaId) return pago;
      if (pago.preferenciaId !== null) {
        throw new PagoError("preferencia_ya_registrada", "El pago ya tiene una preferencia");
      }
      if (pago.estado !== "pendiente") {
        throw new PagoError("pago_no_pendiente", "El pago ya no está pendiente");
      }
      return escribirPago(tx, pagoId, { preferenciaId, actualizadoAt: ahora });
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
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
  /** The pago already has ANOTHER payment: nothing changed (a double payment needs a manual refund). */
  | "pago_distinto"
  /** The paid amount differs from the seña: nothing approved (needs manual review). */
  | "monto_invalido";

export interface ConfirmacionPago {
  resultado: ResultadoConfirmacion;
  pago: Pago;
  turno: Turno;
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
 * Applies an approved payment (idempotent; webhooks are delivered more than once). Under a
 * lock on the turno:
 *  - pago already has this `mp_payment_id` → `ya_procesado`, no writes;
 *  - the pago has another payment → `pago_distinto`; the amount differs → `monto_invalido`
 *    (only `ultimo_error` is noted), no approval either way;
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
      // 1. Find the turno (unlocked read), 2. lock it, 3. re-read and lock the pago.
      const [previo] = await tx
        .select({ turnoId: schema.pago.turnoId })
        .from(schema.pago)
        .where(and(eq(schema.pago.negocioId, negocioId), filtro));
      if (!previo) throw new PagoError("pago_no_encontrado", "No hay un pago para ese turno");
      const [turno] = await tx
        .select()
        .from(schema.turno)
        .where(and(eq(schema.turno.id, previo.turnoId), eq(schema.turno.negocioId, negocioId)))
        .for("update");
      const [pago] = await tx
        .select()
        .from(schema.pago)
        .where(and(eq(schema.pago.negocioId, negocioId), filtro))
        .for("update");
      if (!turno || !pago) {
        throw new PagoError("pago_no_encontrado", "No hay un pago para ese turno");
      }

      if (pago.mpPaymentId !== null) {
        const resultado = pago.mpPaymentId === mpPaymentId ? "ya_procesado" : "pago_distinto";
        return { resultado, pago, turno };
      }
      if (monto !== pago.monto) {
        const marcado = await escribirPago(tx, pago.id, {
          ultimoError: "monto_distinto",
          actualizadoAt: ahora,
        });
        return { resultado: "monto_invalido", pago: marcado, turno };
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
          .returning();
        if (!reservado) throw new Error("el update del turno no devolvió la fila");
        return { resultado: "confirmado", pago: aprobado, turno: reservado };
      }
      if (turno.estado !== "pendiente_sena" && turno.estado !== "cancelado") {
        // Active turno (reservado/completado/ausente) whose pago was still pending: just record it.
        return { resultado: "confirmado", pago: aprobado, turno };
      }

      // Late payment: the plazo is over or the turno is already cancelled.
      let liberado = turno;
      if (turno.estado === "pendiente_sena") {
        const [cancelado] = await tx
          .update(schema.turno)
          .set({ estado: "cancelado", canceladoAt: ahora, venceAt: null })
          .where(and(eq(schema.turno.id, turno.id), eq(schema.turno.estado, "pendiente_sena")))
          .returning();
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

export type ResultadoReembolso =
  | { estado: "reembolsado"; reembolsoId: string }
  /** `error` is a short code ("mp_rechazado", "timeout"…); it is sanitized and capped at 100 characters. */
  | { estado: "reembolso_fallido"; error: string };

/**
 * Records the outcome of the refund request: `reembolso_pendiente → reembolsado |
 * reembolso_fallido` (a failed refund can still end `reembolsado`). Idempotent: reporting
 * the state the pago already has changes nothing (`cambio: false`); any other transition
 * out of a final or unrelated state is `transicion_invalida`.
 */
export async function registrarReembolso(
  db: Db,
  input: { pagoId: string; resultado: ResultadoReembolso; ahora: Date },
): Promise<{ pago: Pago; cambio: boolean }> {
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
      if (pago.estado === r.estado) return { pago, cambio: false };
      const permitido =
        (pago.estado === "reembolso_pendiente" &&
          (r.estado === "reembolsado" || r.estado === "reembolso_fallido")) ||
        (pago.estado === "reembolso_fallido" && r.estado === "reembolsado");
      if (!permitido) {
        throw new PagoError("transicion_invalida", "El estado del pago no admite ese cambio");
      }
      const actualizado = await escribirPago(
        tx,
        pagoId,
        r.estado === "reembolsado"
          ? {
              estado: "reembolsado",
              reembolsoId,
              reembolsadoAt: ahora,
              ultimoError: null,
              actualizadoAt: ahora,
            }
          : {
              estado: "reembolso_fallido",
              ultimoError: sanitizarError(r.error),
              actualizadoAt: ahora,
            },
      );
      return { pago: actualizado, cambio: true };
    });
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
}

/**
 * Registers a webhook delivery (`UNIQUE(proveedor, evento_id)`). A repeated delivery returns
 * `nuevo: false`: when `procesado` is true the caller can ack and skip; when false the first
 * attempt never finished (crash) and the caller should process it again — `confirmarPago`
 * is idempotent, so reprocessing is safe.
 */
export async function registrarWebhookEvento(
  db: Db,
  input: { proveedor: "mercadopago"; eventoId: string; ahora: Date },
): Promise<EventoWebhook> {
  if (input.proveedor !== "mercadopago") {
    throw new PagoError("datos_invalidos", "proveedor no soportado");
  }
  const eventoId = validarIdExterno(input.eventoId, "eventoId");
  const ahora = validarAhora(input.ahora);
  try {
    return await db.transaction(async (tx) => {
      const [nuevo] = await tx
        .insert(schema.webhookEvento)
        .values({ proveedor: input.proveedor, eventoId, recibidoAt: ahora })
        .onConflictDoNothing()
        .returning({ id: schema.webhookEvento.id });
      if (nuevo) return { nuevo: true, procesado: false };
      const [existente] = await tx
        .select({ procesadoAt: schema.webhookEvento.procesadoAt })
        .from(schema.webhookEvento)
        .where(
          and(
            eq(schema.webhookEvento.proveedor, input.proveedor),
            eq(schema.webhookEvento.eventoId, eventoId),
          ),
        );
      return { nuevo: false, procesado: existente?.procesadoAt != null };
    });
  } catch (error) {
    throw traducirErrorPago(error);
  }
}

/** Marks a webhook delivery as processed with a short result code (e.g. "confirmado"). Idempotent. */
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
      .set({ procesadoAt: ahora, resultado: sanitizarError(input.resultado) })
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
