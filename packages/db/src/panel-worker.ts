import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { aFecha, validarTelefonoE164 } from "./clientes.js";
import { ReservaError, validarInstante } from "./reservas.js";
import type * as schema from "./schema.js";
import { assertUuid } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 6 · T4: lecturas y escrituras del worker para las alertas al dueño y los recordatorios. Todo con el login de `turnia_worker`
 * (sin tenant): cada función recibe ids ya resueltos y filtra por ellos. El destino de las alertas (celular verificado) y las
 * preferencias se filtran EN LA CONSULTA: lo que devuelven ya es "se puede avisar", y solo lo no reclamado todavía
 * (`notificacion_enviada`). El job reclama antes de enviar (`reclamarNotificacion`).
 */

const LIMITE_MAX = 500;

function limiteValido(valor: unknown): number {
  if (typeof valor !== "number" || !Number.isInteger(valor) || valor < 1 || valor > LIMITE_MAX) {
    throw new ReservaError("datos_invalidos", `limite debe ser un entero entre 1 y ${LIMITE_MAX}`);
  }
  return valor;
}

/** Cuándo escribió por última vez el cliente con ese teléfono (ventana de 24 h); `null` si nunca escribió o fue borrado. */
export async function ultimoMensajeDeTelefono(
  db: Db,
  input: { negocioId: string; telefono: string },
): Promise<Date | null> {
  assertUuid(input?.negocioId, "negocioId");
  const telefono = validarTelefonoE164(input.telefono);
  if (telefono === null) throw new ReservaError("datos_invalidos", "El teléfono debe ser E.164");
  const r = await db.execute<{ ultimo: Date | string | null }>(sql`
    select cv.ultimo_mensaje_cliente_at as ultimo
    from conversacion cv join cliente c on c.id = cv.cliente_id and c.negocio_id = cv.negocio_id
    where cv.negocio_id = ${input.negocioId} and c.telefono = ${telefono} and c.borrado_at is null`);
  return aFecha(r.rows[0]?.ultimo);
}

/**
 * La conversación de un cliente (la crea sin mensajes si no existe: un cliente cargado a mano nunca escribió). `null` si el
 * cliente no es de ese negocio o está borrado. Idempotente y seguro con llamadas simultáneas.
 */
export async function asegurarConversacionDeCliente(
  db: Db,
  input: { negocioId: string; clienteId: string; ahora: Date },
): Promise<string | null> {
  assertUuid(input?.negocioId, "negocioId");
  assertUuid(input.clienteId, "clienteId");
  const ahora = validarInstante(input.ahora, "ahora");
  const ok = await db.execute<{ id: string }>(sql`
    select id from cliente where id = ${input.clienteId} and negocio_id = ${input.negocioId} and borrado_at is null`);
  if (ok.rows.length === 0) return null;
  await db.execute(sql`
    insert into conversacion (negocio_id, cliente_id, creado_at)
    values (${input.negocioId}, ${input.clienteId}, ${ahora})
    on conflict (negocio_id, cliente_id) do nothing`);
  const r = await db.execute<{ id: string }>(sql`
    select id from conversacion where negocio_id = ${input.negocioId} and cliente_id = ${input.clienteId}`);
  return r.rows[0]?.id ?? null;
}

export type EstadoPagoAlerta =
  | "pendiente"
  | "aprobado"
  | "rechazado"
  | "reembolso_pendiente"
  | "reembolsado"
  | "reembolso_fallido";

export interface CancelacionParaAlertar {
  turnoId: string;
  negocioId: string;
  canceladoAt: Date;
  /** Quién canceló: el cliente (por su cuenta, el bot o el botón del recordatorio) o el negocio (el panel). */
  canceladoPor: "cliente" | "negocio";
  inicio: Date;
  clienteNombre: string;
  servicioNombre: string;
  /** Destino de la alerta (E.164, verificado). */
  celular: string;
  zonaHoraria: string;
  /** El pago del turno, si tiene uno (su estado dice qué pasó con la seña). */
  pago: {
    estado: EstadoPagoAlerta;
    monto: number;
    reembolsoIntentos: number;
  } | null;
}

/**
 * Worker: turnos que estaban `reservado` y alguien canceló (no una reprogramación ni un vencimiento) desde `desde`, de negocios
 * con la alerta "turno cancelado" encendida y el celular verificado, y que todavía no se avisaron (`notificacion_enviada`
 * tipo `turno_cancelado`, clave = id del turno). Del más viejo al más nuevo.
 */
export async function listarCancelacionesParaAlertar(
  db: Db,
  input: { desde: Date; limite: number },
): Promise<CancelacionParaAlertar[]> {
  const desde = validarInstante(input?.desde, "desde");
  const limite = limiteValido(input.limite);
  const r = await db.execute<{
    turno_id: string;
    negocio_id: string;
    cancelado_at: Date | string;
    cancelado_por: "cliente" | "negocio";
    inicio: Date | string;
    cliente_nombre: string;
    servicio_nombre: string;
    celular_dueno: string;
    zona_horaria: string | null;
    pago_estado: EstadoPagoAlerta | null;
    pago_monto: number | null;
    pago_intentos: number | null;
  }>(sql`
    select t.id as turno_id, t.negocio_id, t.cancelado_at, t.cancelado_por, t.inicio, t.cliente_nombre,
           s.nombre as servicio_nombre, a.celular_dueno, cfg.zona_horaria,
           pg.estado as pago_estado, pg.monto as pago_monto, pg.reembolso_intentos as pago_intentos
    from turno t
    join alertas_negocio a on a.negocio_id = t.negocio_id and a.turno_cancelado
         and a.celular_verificado_at is not null and a.celular_dueno is not null
    join servicio s on s.id = t.servicio_id
    left join config_turnos cfg on cfg.negocio_id = t.negocio_id
    left join lateral (
      select p.estado, p.monto, p.reembolso_intentos from pago p
      where p.turno_id = t.id and p.negocio_id = t.negocio_id
      order by (p.reembolso_motivo in ('cancelado_cliente', 'cancelado_negocio')) desc nulls last,
               (p.estado = 'aprobado') desc, p.creado_at, p.id
      limit 1
    ) pg on true
    where t.estado = 'cancelado' and t.cancelado_por in ('cliente', 'negocio')
      and t.cancelado_estado_previo = 'reservado' and t.cancelado_at >= ${desde}
      and not exists (
        select 1 from notificacion_enviada ne
        where ne.negocio_id = t.negocio_id and ne.tipo = 'turno_cancelado' and ne.clave = t.id::text
      )
    order by t.cancelado_at, t.id
    limit ${limite}`);
  return r.rows.map((f) => ({
    turnoId: f.turno_id,
    negocioId: f.negocio_id,
    canceladoAt: aFecha(f.cancelado_at) as Date,
    canceladoPor: f.cancelado_por,
    inicio: aFecha(f.inicio) as Date,
    clienteNombre: f.cliente_nombre,
    servicioNombre: f.servicio_nombre,
    celular: f.celular_dueno,
    zonaHoraria: f.zona_horaria ?? "America/Argentina/Buenos_Aires",
    pago:
      f.pago_estado === null
        ? null
        : {
            estado: f.pago_estado,
            monto: Number(f.pago_monto),
            reembolsoIntentos: Number(f.pago_intentos ?? 0),
          },
  }));
}

export interface SenaParaAlertar {
  pagoId: string;
  negocioId: string;
  turnoId: string;
  monto: number;
  aprobadoAt: Date;
  inicio: Date;
  clienteNombre: string;
  servicioNombre: string;
  celular: string;
  zonaHoraria: string;
}

/**
 * Worker: señas aprobadas desde `desde` cuyo turno quedó `reservado`, de negocios con la alerta "seña recibida" encendida y el
 * celular verificado, y que todavía no se avisaron (tipo `sena_recibida`, clave = id del pago). Una seña de un turno ya
 * cancelado o pagada tarde (reembolso) no es una seña recibida.
 */
export async function listarSenasParaAlertar(
  db: Db,
  input: { desde: Date; limite: number },
): Promise<SenaParaAlertar[]> {
  const desde = validarInstante(input?.desde, "desde");
  const limite = limiteValido(input.limite);
  const r = await db.execute<{
    pago_id: string;
    negocio_id: string;
    turno_id: string;
    monto: number;
    aprobado_at: Date | string;
    inicio: Date | string;
    cliente_nombre: string;
    servicio_nombre: string;
    celular_dueno: string;
    zona_horaria: string | null;
  }>(sql`
    select p.id as pago_id, p.negocio_id, p.turno_id, p.monto, p.aprobado_at, t.inicio, t.cliente_nombre,
           s.nombre as servicio_nombre, a.celular_dueno, cfg.zona_horaria
    from pago p
    join turno t on t.id = p.turno_id and t.negocio_id = p.negocio_id
    join alertas_negocio a on a.negocio_id = p.negocio_id and a.sena_recibida
         and a.celular_verificado_at is not null and a.celular_dueno is not null
    join servicio s on s.id = t.servicio_id
    left join config_turnos cfg on cfg.negocio_id = p.negocio_id
    where p.estado = 'aprobado' and p.aprobado_at >= ${desde} and t.estado = 'reservado'
      and not exists (
        select 1 from notificacion_enviada ne
        where ne.negocio_id = p.negocio_id and ne.tipo = 'sena_recibida' and ne.clave = p.id::text
      )
    order by p.aprobado_at, p.id
    limit ${limite}`);
  return r.rows.map((f) => ({
    pagoId: f.pago_id,
    negocioId: f.negocio_id,
    turnoId: f.turno_id,
    monto: Number(f.monto),
    aprobadoAt: aFecha(f.aprobado_at) as Date,
    inicio: aFecha(f.inicio) as Date,
    clienteNombre: f.cliente_nombre,
    servicioNombre: f.servicio_nombre,
    celular: f.celular_dueno,
    zonaHoraria: f.zona_horaria ?? "America/Argentina/Buenos_Aires",
  }));
}
