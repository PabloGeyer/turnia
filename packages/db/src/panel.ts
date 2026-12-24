import { and, asc, eq, gt, gte, inArray, lt, lte, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { aFecha } from "./clientes.js";
import {
  ReservaError,
  type TenantContext,
  type Turno,
  traducirErrorReserva,
  validarInstante,
} from "./reservas.js";
import * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 6 · T2: lo que el panel y los jobs del worker leen y marcan sobre los turnos. Marcar "¿Vino?" y las métricas corren como
 * `turnia_app` bajo `withTenant` (RLS: solo el negocio activo); el autocompletado, los candidatos al recordatorio y el resumen del
 * día corren como `turnia_worker` (sin tenant, con grants por columna). `ahora` lo aporta quien llama: la base no tiene reloj.
 */

const HORA_MS = 3_600_000;
const DIA_MS = 24 * HORA_MS;
/** A las 48 h del fin del turno sin marcar, un `reservado` se da por `completado` (S9). */
export const AUTOCOMPLETAR_HORAS = 48;
const LIMITE_MAX = 1000;
/** Rango máximo de `leerDatosMetricas`: pasa un mes, el anterior y algo de historia, no toda la vida del negocio. */
export const METRICAS_RANGO_MAX_DIAS = 400;
const RESUMEN_DIA_MAX = 200;

function datosInvalidos(mensaje: string): ReservaError {
  return new ReservaError("datos_invalidos", mensaje);
}

function validarLimite(valor: unknown): number {
  if (typeof valor !== "number" || !Number.isInteger(valor) || valor < 1 || valor > LIMITE_MAX) {
    throw datosInvalidos(`limite debe ser un entero entre 1 y ${LIMITE_MAX}`);
  }
  return valor;
}

function validarRango(desde: unknown, hasta: unknown): { desde: Date; hasta: Date } {
  const d = validarInstante(desde, "desde");
  const h = validarInstante(hasta, "hasta");
  if (d.getTime() >= h.getTime()) throw datosInvalidos("desde debe ser anterior a hasta");
  return { desde: d, hasta: h };
}

// ---------------------------------------------------------------------------
// "¿Vino?" y autocompletado (S9)
// ---------------------------------------------------------------------------

export type AsistenciaEstado = "completado" | "ausente";

/**
 * Miembro (owner o staff): marca un turno que ya empezó como `completado` (vino) o `ausente` (no vino). Solo turnos `reservado` del
 * negocio activo (`cancelado` y `pendiente_sena` → `turno_no_marcable`; uno de otro negocio se ve inexistente). Ambos estados son
 * finales (lo respalda el trigger `turno_validar`): repetir la misma marca es idempotente (`cambio: false`), la contraria es
 * `turno_no_marcable`. Un turno que todavía no empezó (`inicio > ahora`) es `turno_futuro`. No toca pagos: la seña de un ausente se queda
 * en el negocio.
 */
export async function marcarAsistencia(
  db: Db,
  ctx: TenantContext,
  input: { turnoId: string; estado: AsistenciaEstado; ahora: Date },
): Promise<{ turno: Turno; cambio: boolean }> {
  assertUuid(input?.turnoId, "turnoId");
  if (input.estado !== "completado" && input.estado !== "ausente") {
    throw datosInvalidos("estado debe ser completado o ausente");
  }
  const ahora = validarInstante(input.ahora, "ahora");
  try {
    return await withTenant(db, ctx, async (tx) => {
      const [turno] = await tx
        .select()
        .from(schema.turno)
        .where(and(eq(schema.turno.id, input.turnoId), eq(schema.turno.negocioId, ctx.negocioId)))
        .for("update");
      if (!turno) throw new ReservaError("turno_no_encontrado", "El turno no existe");
      if (turno.estado === input.estado) return { turno, cambio: false };
      if (turno.estado !== "reservado") {
        throw new ReservaError("turno_no_marcable", `El turno está ${turno.estado}`);
      }
      if (turno.inicio.getTime() > ahora.getTime()) {
        throw new ReservaError("turno_futuro", "El turno todavía no empezó");
      }
      const [fila] = await tx
        .update(schema.turno)
        .set({ estado: input.estado })
        .where(and(eq(schema.turno.id, turno.id), eq(schema.turno.estado, "reservado")))
        .returning();
      if (!fila) throw new ReservaError("turno_no_marcable", "El turno ya no está reservado");
      return { turno: fila, cambio: true };
    });
  } catch (error) {
    throw traducirErrorReserva(error);
  }
}

export interface TurnoAutocompletado {
  turnoId: string;
  negocioId: string;
}

/**
 * Worker: pasa a `completado` los `reservado` cuyo `fin` + 48 h ya llegó (`fin + 48 h <= ahora`: exactamente a las 48 h ya cuenta),
 * hasta `limite` (1–1000) por transacción, los más viejos primero, con `FOR UPDATE SKIP LOCKED`: corridas simultáneas (y una persona
 * marcando el mismo turno) no se pisan; lo que otro tiene bloqueado se recoge en la pasada siguiente. Nunca toca `pendiente_sena`,
 * `cancelado`, `completado` ni `ausente`. Repetir mientras `hayMas`.
 */
export async function autocompletarVencidos(
  db: Db,
  input: { ahora: Date; limite: number },
): Promise<{ completados: TurnoAutocompletado[]; hayMas: boolean }> {
  const ahora = validarInstante(input?.ahora, "ahora");
  const limite = validarLimite(input.limite);
  const corte = new Date(ahora.getTime() - AUTOCOMPLETAR_HORAS * HORA_MS);
  try {
    return await db.transaction(async (tx) => {
      const filas = await tx
        .select({ id: schema.turno.id, negocioId: schema.turno.negocioId })
        .from(schema.turno)
        .where(and(eq(schema.turno.estado, "reservado"), lte(schema.turno.fin, corte)))
        .orderBy(asc(schema.turno.fin), asc(schema.turno.id))
        .limit(limite + 1)
        .for("update", { skipLocked: true });
      const lote = filas.slice(0, limite);
      if (lote.length === 0) return { completados: [], hayMas: false };
      await tx
        .update(schema.turno)
        .set({ estado: "completado" })
        .where(
          and(
            inArray(
              schema.turno.id,
              lote.map((f) => f.id),
            ),
            eq(schema.turno.estado, "reservado"),
          ),
        );
      return {
        completados: lote.map((f) => ({ turnoId: f.id, negocioId: f.negocioId })),
        hayMas: filas.length > limite,
      };
    });
  } catch (error) {
    throw traducirErrorReserva(error);
  }
}

// ---------------------------------------------------------------------------
// Recordatorios (S8)
// ---------------------------------------------------------------------------

export interface TurnoParaRecordar {
  turnoId: string;
  negocioId: string;
  inicio: Date;
  fin: Date;
  clienteId: string;
  /** E.164 del cliente (nunca nulo: los borrados no se recuerdan). */
  telefono: string;
  clienteNombre: string | null;
  /**
   * Cuándo quedó confirmada la reserva: el más tardío entre la creación del turno y la aprobación de su seña (un turno
   * reprogramado hereda la seña vieja, pero nace ahora). Es el `reservadoEn` de `debeEnviarRecordatorio`.
   */
  reservadoEn: Date;
  /** `null` si el cliente todavía no tiene conversación (no hay dónde registrar el mensaje). */
  conversacionId: string | null;
  /** Abre la ventana de 24 h: fuera de ella el recordatorio va como plantilla. */
  ultimoMensajeClienteAt: Date | null;
  servicioNombre: string;
  profesionalNombre: string;
  negocioNombre: string;
  zonaHoraria: string;
  /** Hora local configurada para el recordatorio (10 por defecto). */
  recordatorioHora: number;
}

/** Clave de `notificacion_enviada` (tipo `recordatorio`) de un turno. */
export function claveRecordatorio(turnoId: string): string {
  return assertUuid(turnoId, "turnoId");
}

/**
 * Worker: turnos `reservado` que empiezan en `[desde, hasta)` y todavía no tienen su recordatorio reclamado
 * (`notificacion_enviada` tipo `recordatorio`, clave = id del turno), de clientes no borrados, del más próximo al más lejano.
 * Solo turnos con `cliente_id` (los cargados a mano sin cliente no tienen un teléfono confiable). El job calcula con
 * `zonaHoraria` y `recordatorioHora` cuándo toca y reclama con `reclamarNotificacion` antes de enviar.
 */
export async function turnosParaRecordar(
  db: Db,
  input: {
    desde: Date;
    hasta: Date;
    limite?: number;
    /** Última fila de la página anterior (por `inicio`, `turnoId`): sigue desde ahí. */
    despues?: { inicio: Date; turnoId: string };
  },
): Promise<TurnoParaRecordar[]> {
  const { desde, hasta } = validarRango(input?.desde, input?.hasta);
  const limite = input.limite === undefined ? 200 : validarLimite(input.limite);
  const despuesInicio = input.despues
    ? validarInstante(input.despues.inicio, "despues.inicio")
    : null;
  const despuesId = input.despues ? assertUuid(input.despues.turnoId, "despues.turnoId") : null;
  const r = await db.execute<{
    turno_id: string;
    negocio_id: string;
    inicio: Date | string;
    fin: Date | string;
    cliente_id: string;
    telefono: string;
    cliente_nombre: string | null;
    reservado_en: Date | string;
    conversacion_id: string | null;
    ultimo_mensaje_cliente_at: Date | string | null;
    servicio_nombre: string;
    profesional_nombre: string;
    negocio_nombre: string;
    zona_horaria: string | null;
    recordatorio_hora: number | null;
  }>(sql`
    select t.id as turno_id, t.negocio_id, t.inicio, t.fin, c.id as cliente_id, c.telefono, c.nombre as cliente_nombre,
           greatest(t.created_at, coalesce(
             (select max(pg.aprobado_at) from pago pg
               where pg.turno_id = t.id and pg.negocio_id = t.negocio_id and pg.estado = 'aprobado'), t.created_at)) as reservado_en,
           cv.id as conversacion_id, cv.ultimo_mensaje_cliente_at, s.nombre as servicio_nombre,
           p.nombre as profesional_nombre, n.nombre as negocio_nombre, cfg.zona_horaria, al.recordatorio_hora
    from turno t
    join cliente c on c.id = t.cliente_id and c.negocio_id = t.negocio_id and c.borrado_at is null
    join servicio s on s.id = t.servicio_id
    join profesional p on p.id = t.profesional_id and p.negocio_id = t.negocio_id
    join negocio n on n.id = t.negocio_id
    left join conversacion cv on cv.cliente_id = c.id and cv.negocio_id = c.negocio_id
    left join config_turnos cfg on cfg.negocio_id = t.negocio_id
    left join alertas_negocio al on al.negocio_id = t.negocio_id
    where t.estado = 'reservado' and t.inicio >= ${desde} and t.inicio < ${hasta}
      and not exists (
        select 1 from notificacion_enviada ne
        where ne.negocio_id = t.negocio_id and ne.tipo = 'recordatorio' and ne.clave = t.id::text
      )
      and (${despuesId}::uuid is null or (t.inicio, t.id) > (${despuesInicio}::timestamptz, ${despuesId}::uuid))
    order by t.inicio, t.id
    limit ${limite}`);
  return r.rows.map((f) => ({
    turnoId: f.turno_id,
    negocioId: f.negocio_id,
    inicio: aFecha(f.inicio) as Date,
    fin: aFecha(f.fin) as Date,
    clienteId: f.cliente_id,
    telefono: f.telefono,
    clienteNombre: f.cliente_nombre,
    reservadoEn: aFecha(f.reservado_en) as Date,
    conversacionId: f.conversacion_id,
    ultimoMensajeClienteAt: aFecha(f.ultimo_mensaje_cliente_at),
    servicioNombre: f.servicio_nombre,
    profesionalNombre: f.profesional_nombre,
    negocioNombre: f.negocio_nombre,
    zonaHoraria: f.zona_horaria ?? "America/Argentina/Buenos_Aires",
    recordatorioHora: Number(f.recordatorio_hora ?? 10),
  }));
}

// ---------------------------------------------------------------------------
// Resumen del día (worker)
// ---------------------------------------------------------------------------

export interface TurnoDelResumen {
  turnoId: string;
  inicio: Date;
  fin: Date;
  clienteNombre: string;
  servicioNombre: string;
  profesionalNombre: string;
  /** El cliente respondió "Confirmo" al recordatorio. */
  confirmado: boolean;
}

export interface ResumenDelDia {
  negocioNombre: string;
  /** Los `reservado` del día, por hora (hasta 200). */
  turnos: TurnoDelResumen[];
  /** Turnos del día que todavía esperan la seña. */
  pendientesSena: number;
  hayMas: boolean;
}

/** Worker: los turnos de `[desde, hasta)` (el día local del negocio, calculado por quien llama) de un negocio; `null` si no existe. */
export async function leerResumenDelDia(
  db: Db,
  input: { negocioId: string; desde: Date; hasta: Date },
): Promise<ResumenDelDia | null> {
  assertUuid(input?.negocioId, "negocioId");
  const { desde, hasta } = validarRango(input.desde, input.hasta);
  const n = await db.execute<{ nombre: string }>(
    sql`select nombre from negocio where id = ${input.negocioId}`,
  );
  const negocio = n.rows[0];
  if (!negocio) return null;
  const r = await db.execute<{
    id: string;
    inicio: Date | string;
    fin: Date | string;
    estado: string;
    cliente_nombre: string;
    servicio_nombre: string;
    profesional_nombre: string;
    confirmado: boolean;
  }>(sql`
    select t.id, t.inicio, t.fin, t.estado, t.cliente_nombre, s.nombre as servicio_nombre,
           p.nombre as profesional_nombre, (ct.turno_id is not null) as confirmado
    from turno t
    join servicio s on s.id = t.servicio_id
    join profesional p on p.id = t.profesional_id and p.negocio_id = t.negocio_id
    left join confirmacion_turno ct on ct.turno_id = t.id
    where t.negocio_id = ${input.negocioId} and t.estado = 'reservado'
      and t.inicio >= ${desde} and t.inicio < ${hasta}
    order by t.inicio, t.id
    limit ${RESUMEN_DIA_MAX + 1}`);
  const pendientes = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from turno
    where negocio_id = ${input.negocioId} and estado = 'pendiente_sena' and inicio >= ${desde} and inicio < ${hasta}`);
  return {
    negocioNombre: negocio.nombre,
    turnos: r.rows.slice(0, RESUMEN_DIA_MAX).map((f) => ({
      turnoId: f.id,
      inicio: aFecha(f.inicio) as Date,
      fin: aFecha(f.fin) as Date,
      clienteNombre: f.cliente_nombre,
      servicioNombre: f.servicio_nombre,
      profesionalNombre: f.profesional_nombre,
      confirmado: f.confirmado,
    })),
    pendientesSena: Number(pendientes.rows[0]?.n ?? 0),
    hayMas: r.rows.length > RESUMEN_DIA_MAX,
  };
}

// ---------------------------------------------------------------------------
// Datos para las métricas (S2)
// ---------------------------------------------------------------------------

export interface TurnoParaMetricas {
  id: string;
  estado: Turno["estado"];
  inicio: Date;
  fin: Date;
  precio: number;
  senaMonto: number;
  clienteId: string | null;
  profesionalId: string;
  servicioId: string;
}

export interface PagoParaMetricas {
  id: string;
  turnoId: string;
  monto: number;
  estado: string;
  aprobadoAt: Date | null;
  reembolsadoAt: Date | null;
  reembolsoMotivo: string | null;
}

export interface DatosMetricas {
  /** Turnos que empiezan en `[desde, hasta)`, por inicio. */
  turnos: TurnoParaMetricas[];
  /** Pagos (aprobados o ya reembolsados) de esos turnos, aunque se hayan aprobado o reembolsado fuera del rango. */
  pagos: PagoParaMetricas[];
  /** Horario del negocio y de cada profesional (`desde`/`hasta` en hora local, `HH:MM:SS`). */
  franjas: { profesionalId: string | null; diaSemana: number; desde: string; hasta: string }[];
  /** Bloqueos que se solapan con el rango. */
  bloqueos: { profesionalId: string | null; inicio: Date; fin: Date }[];
  /** Feriados desde un día antes del rango hasta un día después (la zona del negocio mueve el borde). */
  feriados: { fecha: string; tipo: string }[];
  profesionales: { id: string; activo: boolean; diasFranco: number[]; horariosPropios: boolean }[];
  /** `null` si el negocio no tiene configuración. */
  config: { zonaHoraria: string; atiendeFeriados: boolean } | null;
  /**
   * Primer turno (reservado, completado o ausente, mirando toda la historia, no solo el rango) de cada cliente con turnos en el
   * rango: distingue nuevos de recurrentes sin traer años de turnos.
   */
  clientesPrimerTurno: { clienteId: string; primerInicio: Date }[];
}

/**
 * Miembro (owner o staff): los datos crudos que usan las funciones puras de métricas de `@turnia/core`, leídos bajo RLS (un negocio
 * ajeno, o quien no es miembro, recibe todo vacío). `[desde, hasta)` es de a lo sumo 400 días. No calcula nada.
 */
export async function leerDatosMetricas(
  db: Db,
  ctx: TenantContext,
  input: { desde: Date; hasta: Date },
): Promise<DatosMetricas> {
  const { desde, hasta } = validarRango(input?.desde, input?.hasta);
  if (hasta.getTime() - desde.getTime() > METRICAS_RANGO_MAX_DIAS * DIA_MS) {
    throw datosInvalidos(`El rango no puede pasar de ${METRICAS_RANGO_MAX_DIAS} días`);
  }
  const fecha = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const feriadoDesde = fecha(desde.getTime() - DIA_MS);
  const feriadoHasta = fecha(hasta.getTime() + DIA_MS);
  try {
    return await withTenant(db, ctx, async (tx) => {
      const negocioId = ctx.negocioId;
      const turnos = await tx
        .select({
          id: schema.turno.id,
          estado: schema.turno.estado,
          inicio: schema.turno.inicio,
          fin: schema.turno.fin,
          precio: schema.turno.precio,
          senaMonto: schema.turno.senaMonto,
          clienteId: schema.turno.clienteId,
          profesionalId: schema.turno.profesionalId,
          servicioId: schema.turno.servicioId,
        })
        .from(schema.turno)
        .where(
          and(
            eq(schema.turno.negocioId, negocioId),
            gte(schema.turno.inicio, desde),
            lt(schema.turno.inicio, hasta),
          ),
        )
        .orderBy(asc(schema.turno.inicio), asc(schema.turno.id));
      const pagos = await tx
        .select({
          id: schema.pago.id,
          turnoId: schema.pago.turnoId,
          monto: schema.pago.monto,
          estado: schema.pago.estado,
          aprobadoAt: schema.pago.aprobadoAt,
          reembolsadoAt: schema.pago.reembolsadoAt,
          reembolsoMotivo: schema.pago.reembolsoMotivo,
        })
        .from(schema.pago)
        .where(
          and(
            eq(schema.pago.negocioId, negocioId),
            // Por los turnos del rango, no por la fecha del pago: la seña de un ausente/cancelado se aprobó antes de `desde`.
            inArray(
              schema.pago.turnoId,
              tx
                .select({ id: schema.turno.id })
                .from(schema.turno)
                .where(
                  and(
                    eq(schema.turno.negocioId, negocioId),
                    gte(schema.turno.inicio, desde),
                    lt(schema.turno.inicio, hasta),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(schema.pago.aprobadoAt), asc(schema.pago.id));
      const franjas = await tx
        .select({
          profesionalId: schema.franjaHoraria.profesionalId,
          diaSemana: schema.franjaHoraria.diaSemana,
          desde: schema.franjaHoraria.desde,
          hasta: schema.franjaHoraria.hasta,
        })
        .from(schema.franjaHoraria)
        .where(eq(schema.franjaHoraria.negocioId, negocioId))
        .orderBy(
          asc(schema.franjaHoraria.diaSemana),
          asc(schema.franjaHoraria.desde),
          asc(schema.franjaHoraria.id),
        );
      const bloqueos = await tx
        .select({
          profesionalId: schema.bloqueo.profesionalId,
          inicio: schema.bloqueo.inicio,
          fin: schema.bloqueo.fin,
        })
        .from(schema.bloqueo)
        .where(
          and(
            eq(schema.bloqueo.negocioId, negocioId),
            lt(schema.bloqueo.inicio, hasta),
            gt(schema.bloqueo.fin, desde),
          ),
        )
        .orderBy(asc(schema.bloqueo.inicio), asc(schema.bloqueo.id));
      // `feriado` es global (sin RLS): a quien no es miembro del negocio activo no se le devuelve nada.
      const esMiembro = await tx.execute<{ es: boolean }>(
        sql`select public.es_miembro(${negocioId}::uuid) as es`,
      );
      const feriados = !esMiembro.rows[0]?.es
        ? []
        : await tx
            .select({ fecha: schema.feriado.fecha, tipo: schema.feriado.tipo })
            .from(schema.feriado)
            .where(
              and(gte(schema.feriado.fecha, feriadoDesde), lte(schema.feriado.fecha, feriadoHasta)),
            )
            .orderBy(asc(schema.feriado.fecha));
      const profesionales = await tx
        .select({
          id: schema.profesional.id,
          activo: schema.profesional.activo,
          diasFranco: schema.profesional.diasFranco,
          horariosPropios: schema.profesional.horariosPropios,
        })
        .from(schema.profesional)
        .where(eq(schema.profesional.negocioId, negocioId))
        .orderBy(asc(schema.profesional.id));
      const [config] = await tx
        .select({
          zonaHoraria: schema.configTurnos.zonaHoraria,
          atiendeFeriados: schema.configTurnos.atiendeFeriados,
        })
        .from(schema.configTurnos)
        .where(eq(schema.configTurnos.negocioId, negocioId));
      const primeros = await tx.execute<{ cliente_id: string; primer_inicio: Date | string }>(sql`
        select cliente_id, min(inicio) as primer_inicio
        from turno
        where negocio_id = ${negocioId} and cliente_id is not null
          and estado in ('reservado', 'completado', 'ausente')
          and cliente_id in (
            select cliente_id from turno
            where negocio_id = ${negocioId} and cliente_id is not null and inicio >= ${desde} and inicio < ${hasta}
          )
        group by cliente_id
        order by cliente_id`);
      return {
        turnos,
        pagos,
        franjas,
        bloqueos,
        feriados,
        profesionales: profesionales.map((p) => ({ ...p, diasFranco: p.diasFranco.map(Number) })),
        config: config ?? null,
        clientesPrimerTurno: primeros.rows.map((f) => ({
          clienteId: f.cliente_id,
          primerInicio: aFecha(f.primer_inicio) as Date,
        })),
      };
    });
  } catch (error) {
    throw traducirErrorReserva(error);
  }
}
