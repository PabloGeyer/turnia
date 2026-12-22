import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { aFecha } from "./clientes.js";
import { ConversacionError, type EstadoEnvio } from "./conversaciones.js";
import * as schema from "./schema.js";
import { assertUuid } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 5 · T5: lecturas y escrituras que el worker necesita para atender una conversación. Todo con el login de
 * `turnia_worker` (sin tenant): cada función recibe ids ya resueltos y filtra por ellos. Ninguna devuelve más datos
 * personales de los que el bot necesita para contestar (teléfono y nombre del cliente de ESA conversación).
 */

export interface ConversacionParaBot {
  conversacionId: string;
  negocioId: string;
  clienteId: string;
  estado: "bot" | "humano";
  ultimoMensajeClienteAt: Date | null;
  /** E.164; `null` si el cliente fue borrado (no se le escribe más). */
  telefono: string | null;
  nombre: string | null;
  borrado: boolean;
}

/** La conversación con los datos del cliente; `null` si no existe. */
export async function leerConversacionParaBot(
  db: Db,
  conversacionId: string,
): Promise<ConversacionParaBot | null> {
  assertUuid(conversacionId, "conversacionId");
  const r = await db.execute<{
    id: string;
    negocio_id: string;
    cliente_id: string;
    estado: "bot" | "humano";
    ultimo_mensaje_cliente_at: Date | string | null;
    telefono: string | null;
    nombre: string | null;
    borrado_at: Date | string | null;
  }>(sql`
    select cv.id, cv.negocio_id, cv.cliente_id, cv.estado, cv.ultimo_mensaje_cliente_at,
           c.telefono, c.nombre, c.borrado_at
    from conversacion cv join cliente c on c.id = cv.cliente_id and c.negocio_id = cv.negocio_id
    where cv.id = ${conversacionId}`);
  const f = r.rows[0];
  if (!f) return null;
  return {
    conversacionId: f.id,
    negocioId: f.negocio_id,
    clienteId: f.cliente_id,
    estado: f.estado,
    ultimoMensajeClienteAt: aFecha(f.ultimo_mensaje_cliente_at),
    telefono: f.borrado_at === null ? f.telefono : null,
    nombre: f.borrado_at === null ? f.nombre : null,
    borrado: f.borrado_at !== null,
  };
}

export interface EntrantePendiente {
  id: string;
  orden: number;
  tipo: "texto" | "audio" | "imagen" | "otro";
  /** `null`: audio sin transcribir (o sin contenido). */
  contenido: string | null;
  creadoAt: Date;
}

/** Entrantes que el bot todavía no atendió, del más viejo al más nuevo (hasta 50). */
export async function listarEntrantesPendientes(
  db: Db,
  conversacionId: string,
): Promise<EntrantePendiente[]> {
  assertUuid(conversacionId, "conversacionId");
  const filas = await db
    .select({
      id: schema.mensaje.id,
      orden: schema.mensaje.orden,
      tipo: schema.mensaje.tipo,
      contenido: schema.mensaje.contenido,
      creadoAt: schema.mensaje.creadoAt,
    })
    .from(schema.mensaje)
    .where(
      and(
        eq(schema.mensaje.conversacionId, conversacionId),
        eq(schema.mensaje.direccion, "entrante"),
        isNull(schema.mensaje.atendidoAt),
      ),
    )
    .orderBy(schema.mensaje.orden)
    .limit(50);
  return filas.map((f) => ({ ...f, orden: Number(f.orden) })) as EntrantePendiente[];
}

export interface SalientePendiente {
  id: string;
  tipo: "texto" | "plantilla" | "link_sena";
  contenido: string;
  claveEnvio: string | null;
  creadoAt: Date;
}

/** Respuestas del bot y avisos del sistema guardados pero todavía sin enviar (`pendiente`): un envío que se cortó a la mitad. */
export async function listarSalientesPendientes(
  db: Db,
  conversacionId: string,
): Promise<SalientePendiente[]> {
  assertUuid(conversacionId, "conversacionId");
  const filas = await db
    .select({
      id: schema.mensaje.id,
      tipo: schema.mensaje.tipo,
      contenido: schema.mensaje.contenido,
      claveEnvio: schema.mensaje.claveEnvio,
      creadoAt: schema.mensaje.creadoAt,
    })
    .from(schema.mensaje)
    .where(
      and(
        eq(schema.mensaje.conversacionId, conversacionId),
        eq(schema.mensaje.direccion, "saliente"),
        inArray(schema.mensaje.autor, ["bot", "sistema"]),
        eq(schema.mensaje.estadoEnvio, "pendiente"),
      ),
    )
    .orderBy(schema.mensaje.orden)
    .limit(20);
  return filas
    .filter((f) => f.contenido !== null)
    .map((f) => ({ ...f, contenido: f.contenido as string })) as SalientePendiente[];
}

/** Marca entrantes como atendidos (el bot los respondió o los descartó). Idempotente; devuelve cuántos cambió. */
export async function marcarMensajesAtendidos(
  db: Db,
  input: { conversacionId: string; mensajeIds: string[]; ahora: Date },
): Promise<number> {
  assertUuid(input.conversacionId, "conversacionId");
  const ids = input.mensajeIds.map((id) => assertUuid(id, "mensajeIds"));
  if (ids.length === 0) return 0;
  const filas = await db
    .update(schema.mensaje)
    .set({ atendidoAt: input.ahora })
    .where(
      and(
        eq(schema.mensaje.conversacionId, input.conversacionId),
        eq(schema.mensaje.direccion, "entrante"),
        isNull(schema.mensaje.atendidoAt),
        inArray(schema.mensaje.id, ids),
      ),
    )
    .returning({ id: schema.mensaje.id });
  return filas.length;
}

/**
 * Guarda la transcripción de un audio entrante (solo mientras no tiene contenido: la base rechaza cambiar un texto ya
 * guardado). `false` si el mensaje no es un audio sin transcribir de esa conversación.
 */
export async function guardarTranscripcion(
  db: Db,
  input: { conversacionId: string; mensajeId: string; texto: string },
): Promise<boolean> {
  assertUuid(input.conversacionId, "conversacionId");
  assertUuid(input.mensajeId, "mensajeId");
  if (typeof input.texto !== "string" || input.texto.length < 1 || input.texto.length > 4096) {
    throw new ConversacionError(
      "datos_invalidos",
      "La transcripción debe tener entre 1 y 4096 caracteres",
    );
  }
  const filas = await db
    .update(schema.mensaje)
    .set({ contenido: input.texto })
    .where(
      and(
        eq(schema.mensaje.id, input.mensajeId),
        eq(schema.mensaje.conversacionId, input.conversacionId),
        eq(schema.mensaje.direccion, "entrante"),
        eq(schema.mensaje.tipo, "audio"),
        isNull(schema.mensaje.contenido),
      ),
    )
    .returning({ id: schema.mensaje.id });
  return filas.length > 0;
}

/** Orden de los estados de entrega: Meta puede reportarlos fuera de orden y nunca se retrocede. */
const PREVIOS_PERMITIDOS: Record<"enviado" | "entregado" | "leido" | "fallido", EstadoEnvio[]> = {
  enviado: ["pendiente"],
  entregado: ["pendiente", "enviado"],
  leido: ["pendiente", "enviado", "entregado"],
  fallido: ["pendiente", "enviado"],
};

/**
 * Webhook de estados: actualiza `estado_envio` del saliente con ese `wa_message_id` del negocio. Solo avanza
 * (enviado → entregado → leído; `fallido` solo desde pendiente/enviado) y no toca un mensaje cancelado. `true` si cambió algo.
 */
export async function registrarEstadoEntrega(
  db: Db,
  input: {
    negocioId: string;
    waMessageId: string;
    estado: "enviado" | "entregado" | "leido" | "fallido";
  },
): Promise<boolean> {
  assertUuid(input.negocioId, "negocioId");
  const previos = PREVIOS_PERMITIDOS[input.estado];
  if (!previos || typeof input.waMessageId !== "string" || input.waMessageId.length < 1) {
    throw new ConversacionError("datos_invalidos", "Estado de entrega inválido");
  }
  const filas = await db
    .update(schema.mensaje)
    .set({ estadoEnvio: input.estado })
    .where(
      and(
        eq(schema.mensaje.negocioId, input.negocioId),
        eq(schema.mensaje.waMessageId, input.waMessageId),
        eq(schema.mensaje.direccion, "saliente"),
        inArray(schema.mensaje.estadoEnvio, previos),
      ),
    )
    .returning({ id: schema.mensaje.id });
  return filas.length > 0;
}

export interface ConversacionPendiente {
  negocioId: string;
  conversacionId: string;
}

/**
 * Red de seguridad del job `atender-conversacion`: conversaciones con entrantes sin atender (y en `bot`) o con una
 * respuesta del bot sin enviar, creados entre `ahora - maxAntiguedadMs` y `ahora - minAntiguedadMs` (los más recientes
 * todavía los está atendiendo su job; los más viejos ya no se contestan solos).
 */
export async function listarConversacionesPendientes(
  db: Db,
  input: { ahora: Date; minAntiguedadMs: number; maxAntiguedadMs: number; limite: number },
): Promise<ConversacionPendiente[]> {
  const desde = new Date(input.ahora.getTime() - input.maxAntiguedadMs);
  const hasta = new Date(input.ahora.getTime() - input.minAntiguedadMs);
  const limite = Math.min(Math.max(Math.trunc(input.limite), 1), 500);
  const r = await db.execute<{ negocio_id: string; conversacion_id: string }>(sql`
    select negocio_id, conversacion_id from (
      select m.negocio_id, m.conversacion_id, m.creado_at
      from mensaje m join conversacion cv on cv.id = m.conversacion_id and cv.negocio_id = m.negocio_id
      where m.direccion = 'entrante' and m.atendido_at is null and cv.estado = 'bot'
        and m.creado_at >= ${desde} and m.creado_at <= ${hasta}
      union all
      select m.negocio_id, m.conversacion_id, m.creado_at
      from mensaje m
      where m.direccion = 'saliente' and m.autor in ('bot', 'sistema') and m.estado_envio = 'pendiente'
        and m.creado_at >= ${desde} and m.creado_at <= ${hasta}
    ) t
    group by negocio_id, conversacion_id
    order by min(creado_at)
    limit ${limite}`);
  return r.rows.map((f) => ({ negocioId: f.negocio_id, conversacionId: f.conversacion_id }));
}

export interface ConversacionDeTurno {
  conversacionId: string;
  clienteId: string;
}

/** La conversación del cliente al que pertenece un turno; `null` si el turno no tiene cliente o el cliente nunca escribió. */
export async function conversacionDeTurno(
  db: Db,
  input: { negocioId: string; turnoId: string },
): Promise<ConversacionDeTurno | null> {
  assertUuid(input.negocioId, "negocioId");
  assertUuid(input.turnoId, "turnoId");
  const r = await db.execute<{ conversacion_id: string; cliente_id: string }>(sql`
    select cv.id as conversacion_id, t.cliente_id
    from turno t join conversacion cv on cv.cliente_id = t.cliente_id and cv.negocio_id = t.negocio_id
    where t.id = ${input.turnoId} and t.negocio_id = ${input.negocioId}`);
  const f = r.rows[0];
  return f ? { conversacionId: f.conversacion_id, clienteId: f.cliente_id } : null;
}

export interface PersonaPendiente {
  mensajeId: string;
  negocioId: string;
  conversacionId: string;
  /** `null`: el cliente fue borrado y el texto se borró con él (no se envía). */
  contenido: string | null;
  estadoEnvio: EstadoEnvio;
  creadoAt: Date;
}

/**
 * Un mensaje que una persona del negocio escribió desde el panel (autor `persona`) tal como lo ve el worker para
 * enviarlo por WhatsApp; `null` si no existe o no es de ese negocio.
 */
export async function leerMensajePersona(
  db: Db,
  input: { negocioId: string; mensajeId: string },
): Promise<PersonaPendiente | null> {
  assertUuid(input.negocioId, "negocioId");
  assertUuid(input.mensajeId, "mensajeId");
  const [f] = await db
    .select({
      mensajeId: schema.mensaje.id,
      negocioId: schema.mensaje.negocioId,
      conversacionId: schema.mensaje.conversacionId,
      contenido: schema.mensaje.contenido,
      estadoEnvio: schema.mensaje.estadoEnvio,
      creadoAt: schema.mensaje.creadoAt,
    })
    .from(schema.mensaje)
    .where(
      and(
        eq(schema.mensaje.id, input.mensajeId),
        eq(schema.mensaje.negocioId, input.negocioId),
        eq(schema.mensaje.direccion, "saliente"),
        eq(schema.mensaje.autor, "persona"),
      ),
    );
  return f ? ({ ...f } as PersonaPendiente) : null;
}

/**
 * Red de seguridad del job `enviar-mensaje-persona`: mensajes de personas todavía `pendiente` creados entre
 * `ahora - maxAntiguedadMs` y `ahora - minAntiguedadMs` (el panel guarda y después encola: si Redis estaba caído no hay job).
 */
export async function listarPersonasPendientes(
  db: Db,
  input: { ahora: Date; minAntiguedadMs: number; maxAntiguedadMs: number; limite: number },
): Promise<{ negocioId: string; mensajeId: string }[]> {
  const desde = new Date(input.ahora.getTime() - input.maxAntiguedadMs);
  const hasta = new Date(input.ahora.getTime() - input.minAntiguedadMs);
  const limite = Math.min(Math.max(Math.trunc(input.limite), 1), 500);
  const r = await db.execute<{ negocio_id: string; id: string }>(sql`
    select negocio_id, id from mensaje
    where direccion = 'saliente' and autor = 'persona' and estado_envio = 'pendiente'
      and creado_at >= ${desde} and creado_at <= ${hasta}
    order by orden
    limit ${limite}`);
  return r.rows.map((f) => ({ negocioId: f.negocio_id, mensajeId: f.id }));
}
