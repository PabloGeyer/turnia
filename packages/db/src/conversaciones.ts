import { createHash } from "node:crypto";
import { VENTANA_SERVICIO_MS, ventanaAbierta as ventanaAbiertaCore } from "@turnia/core";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  aFecha,
  ClienteError,
  upsertClienteEnTx,
  validarNombreOpcional,
  validarTelefonoE164,
} from "./clientes.js";
import { sqlstateDe, type TenantContext } from "./reservas.js";
import * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 5 · T2 (S4, S6): conversaciones y mensajes de WhatsApp por negocio.
 *
 *   - Worker (sin tenant, login de `turnia_worker`): `registrarMensajeEntrante`, `registrarMensajeSaliente` (el bot),
 *     `derivarConversacion`, `marcarEstadoEnvio`, `listarMensajesRecientes`.
 *   - Panel (`turnia_app` bajo `withTenant`): `tomarConversacion`, `devolverAlBot`, `responderComoPersona`,
 *     `listarConversaciones`, `obtenerConversacion` (cualquier miembro del negocio activo).
 *
 * CARRERA bot ↔ humano. Quien cambia el estado (derivar, tomar, devolver) bloquea la fila de la conversación
 * `FOR UPDATE`; quien escribe como bot o como persona la toma `FOR SHARE` (el trigger `mensaje_validar` lo hace también,
 * así vale para cualquier escritor) y verifica el estado bajo ese lock. Resultado: o la respuesta se registró ANTES
 * (y el cambio de estado esperó a su commit: queda ordenado después) o el cambio ya hizo commit y la respuesta se
 * rechaza (`{ enviar: false, motivo: "humano" }`). Quien envía por WhatsApp solo lo hace después de que
 * `registrarMensajeSaliente` devuelva `enviar: true`.
 */

/** Ventana de 24 h para texto libre (Meta): la constante de `@turnia/core`, no una copia. */
export const VENTANA_MENSAJES_MS = VENTANA_SERVICIO_MS;
export const MENSAJE_CONTENIDO_MAX = 4096;
export const WA_MESSAGE_ID_MAX = 256;
const MOTIVO_REGEX = /^[a-z0-9_]{1,100}$/;

export type ConversacionEstado = "bot" | "humano";
export type TipoEntrante = "texto" | "audio" | "imagen" | "otro";
export type TipoSaliente = "texto" | "plantilla" | "link_sena";
export type EstadoEnvio = "pendiente" | "enviado" | "entregado" | "leido" | "fallido" | "cancelado";

export type ConversacionCodigo =
  | "datos_invalidos"
  | "conversacion_no_encontrada"
  | "mensaje_no_encontrado"
  /** Otra persona ya tomó la conversación. */
  | "ya_tomada"
  /** La conversación ya está en manos del bot. */
  | "ya_en_bot"
  /** Una persona solo escribe mientras la conversación está en `humano`. */
  | "no_esta_en_humano"
  /** Pasaron 24 h desde el último mensaje del cliente: solo plantillas. */
  | "fuera_de_ventana"
  | "sin_acceso"
  | "error_base";

/** Expected failure of a conversation operation. `codigo` is stable; `message` is Spanish and never carries SQL or client data. */
export class ConversacionError extends Error {
  constructor(
    readonly codigo: ConversacionCodigo,
    message: string,
  ) {
    super(message);
    this.name = "ConversacionError";
  }
}

function traducirError(error: unknown): unknown {
  if (error instanceof ConversacionError) return error;
  if (error instanceof ClienteError) {
    return new ConversacionError(
      error.codigo === "datos_invalidos" ? "datos_invalidos" : "error_base",
      error.message,
    );
  }
  const code = sqlstateDe(error);
  if (code === "42501")
    return new ConversacionError("sin_acceso", "No tenés acceso a esa conversación.");
  const message = error instanceof Error ? error.message : "";
  if ((code !== undefined && /^[0-9A-Z]{5}$/.test(code)) || message.startsWith("Failed query")) {
    return new ConversacionError("error_base", "No pudimos guardar el mensaje. Probá de nuevo.");
  }
  return error;
}

function constraintDe(error: unknown): string | undefined {
  const e = error as { constraint?: unknown; cause?: { constraint?: unknown } } | null;
  const c = e?.cause?.constraint ?? e?.constraint;
  return typeof c === "string" ? c : undefined;
}

function invalido(mensaje: string): never {
  throw new ConversacionError("datos_invalidos", mensaje);
}

function instante(valor: unknown, campo: string): Date {
  if (!(valor instanceof Date) || Number.isNaN(valor.getTime()))
    invalido(`${campo} debe ser un instante válido`);
  return valor as Date;
}

function texto(valor: unknown, campo: string, opcional: boolean): string | null {
  if (valor === null || valor === undefined) {
    if (opcional) return null;
    invalido(`${campo} es obligatorio`);
  }
  if (
    typeof valor !== "string" ||
    valor.length === 0 ||
    valor.length > MENSAJE_CONTENIDO_MAX ||
    valor.includes("\u0000")
  ) {
    invalido(`${campo} debe ser un texto de 1 a ${MENSAJE_CONTENIDO_MAX} caracteres`);
  }
  return valor as string;
}

function waId(valor: unknown): string {
  if (
    typeof valor !== "string" ||
    valor.length === 0 ||
    valor.length > WA_MESSAGE_ID_MAX ||
    valor.includes("\u0000")
  ) {
    invalido(`waMessageId debe ser un texto de 1 a ${WA_MESSAGE_ID_MAX} caracteres`);
  }
  return valor as string;
}

/** Same hash `borrarCliente` stores in place of a deleted cliente's wa_message_id. */
export function hashWaMessageId(id: string): string {
  return `sha256:${createHash("sha256").update(id, "utf8").digest("hex")}`;
}

// ---------------------------------------------------------------------------
// Worker: mensajes entrantes
// ---------------------------------------------------------------------------

export interface MensajeEntranteInput {
  negocioId: string;
  /** E.164. */
  telefono: string;
  /** Nombre del perfil de WhatsApp, si vino. */
  nombre?: string | null;
  waMessageId: string;
  tipo: TipoEntrante;
  /** Texto, o `null` para un audio/imagen sin texto todavía. Se trata siempre como DATO, nunca como instrucción. */
  contenido: string | null;
  /** Instante del mensaje (el reloj lo aporta quien llama). */
  ahora: Date;
}

export interface MensajeEntranteResultado {
  /** `true` si ese `waMessageId` ya estaba registrado: no se escribió nada. */
  duplicado: boolean;
  clienteId: string;
  conversacionId: string;
  mensajeId: string;
  clienteNuevo: boolean;
  /** `false` si es un duplicado o si la conversación está en `humano`. */
  debeResponderBot: boolean;
}

const TIPOS_ENTRANTES: readonly string[] = ["texto", "audio", "imagen", "otro"];

/** Señal interna para abortar (rollback) la transacción de una reentrega que perdió la carrera. */
class DuplicadoEntrante extends Error {
  constructor(readonly resultado: MensajeEntranteResultado) {
    super("mensaje entrante duplicado");
  }
}

async function conReintentoDeadlock<T>(fn: () => Promise<T>): Promise<T> {
  for (let intento = 1; ; intento++) {
    try {
      return await fn();
    } catch (error) {
      const code = sqlstateDe(error);
      if ((code === "40P01" || code === "40001") && intento < 3) continue;
      throw error;
    }
  }
}

/**
 * Registra un mensaje del cliente, IDEMPOTENTE por `waMessageId` (Meta reentrega): reconoce o crea al cliente y
 * la conversación (dos mensajes simultáneos de un número nuevo dejan UN cliente y UNA conversación), guarda el mensaje,
 * mueve la ventana de 24 h (nunca hacia atrás) y dice si el bot debe responder (`false` si está en `humano`).
 * Todo en una transacción: o queda todo o no queda nada.
 */
export async function registrarMensajeEntrante(
  db: Db,
  input: MensajeEntranteInput,
): Promise<MensajeEntranteResultado> {
  assertUuid(input.negocioId, "negocioId");
  const telefono = validarTelefonoE164(input.telefono);
  if (telefono === null) invalido("El teléfono debe estar en formato E.164");
  const tipo = input.tipo;
  if (!TIPOS_ENTRANTES.includes(tipo))
    invalido("El tipo de un mensaje entrante es texto, audio, imagen u otro");
  const contenido = texto(input.contenido, "contenido", tipo !== "texto");
  const waMessageId = waId(input.waMessageId);
  const ahora = instante(input.ahora, "ahora");
  let nombre: string | null;
  try {
    nombre = validarNombreOpcional(input.nombre);
  } catch (error) {
    throw traducirError(error);
  }
  const negocioId = input.negocioId;
  const hash = hashWaMessageId(waMessageId);

  try {
    return await conReintentoDeadlock(() =>
      db.transaction(async (tx) => {
        // 1. Reentrega: ya está (o es de un cliente borrado, guardado con su hash).
        const previo = await tx.execute<{
          id: string;
          conversacion_id: string;
          cliente_id: string;
        }>(sql`
          select m.id, m.conversacion_id, cv.cliente_id
          from mensaje m join conversacion cv on cv.id = m.conversacion_id and cv.negocio_id = m.negocio_id
          where m.negocio_id = ${negocioId} and m.wa_message_id in (${waMessageId}, ${hash})`);
        const p = previo.rows[0];
        if (p) {
          return {
            duplicado: true,
            clienteId: p.cliente_id,
            conversacionId: p.conversacion_id,
            mensajeId: p.id,
            clienteNuevo: false,
            debeResponderBot: false,
          };
        }
        // 2. Cliente y conversación (ON CONFLICT: un solo ganador bajo concurrencia).
        const { cliente, creado } = await upsertClienteEnTx(
          tx,
          { negocioId, telefono: telefono as string, nombre, ahora },
          true,
        );
        const conv = await tx.execute<{ id: string; estado: string }>(sql`
          insert into conversacion (negocio_id, cliente_id, creado_at, ultimo_mensaje_cliente_at)
          values (${negocioId}, ${cliente.id}, ${ahora}, ${ahora})
          on conflict (negocio_id, cliente_id) do update set
            ultimo_mensaje_cliente_at = greatest(conversacion.ultimo_mensaje_cliente_at, excluded.ultimo_mensaje_cliente_at)
          returning id, estado`);
        const c = conv.rows[0];
        if (!c) throw new Error("el upsert de la conversación no devolvió la fila");
        // 3. El mensaje; si otra entrega simultánea ganó, DO NOTHING y es un duplicado.
        const ins = await tx.execute<{ id: string }>(sql`
          insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, wa_message_id, creado_at)
          values (${c.id}, ${negocioId}, 'entrante', 'cliente', ${tipo}, ${contenido}, ${waMessageId}, ${ahora})
          on conflict (negocio_id, wa_message_id) do nothing
          returning id`);
        const nuevo = ins.rows[0];
        if (!nuevo) {
          // Otra entrega del mismo mensaje ganó mientras esperábamos: el upsert de arriba pudo haber movido
          // `ultimo_contacto_at` / `ultimo_mensaje_cliente_at` con el `ahora` de esta reentrega. Se deshace TODO
          // (rollback) y se devuelve lo que ya está guardado: un duplicado no deja rastro.
          const [existente] = (
            await tx.execute<{ id: string }>(sql`
              select id from mensaje where negocio_id = ${negocioId} and wa_message_id = ${waMessageId}`)
          ).rows;
          throw new DuplicadoEntrante({
            duplicado: true,
            clienteId: cliente.id,
            conversacionId: c.id,
            mensajeId: existente?.id ?? "",
            clienteNuevo: false,
            debeResponderBot: false,
          });
        }
        return {
          duplicado: false,
          clienteId: cliente.id,
          conversacionId: c.id,
          mensajeId: nuevo.id,
          clienteNuevo: creado,
          debeResponderBot: c.estado === "bot",
        };
      }),
    );
  } catch (error) {
    if (error instanceof DuplicadoEntrante) return error.resultado;
    throw traducirError(error);
  }
}

// ---------------------------------------------------------------------------
// Worker: respuestas del bot
// ---------------------------------------------------------------------------

export type MensajeSalienteResultado =
  /** `reanudado`: ese `claveEnvio` ya tenía su mensaje, todavía `pendiente` (un reintento): hay que terminar de enviarlo. */
  | { enviar: true; mensajeId: string; reanudado?: boolean }
  | { enviar: false; motivo: "humano" | "fuera_de_ventana" | "cliente_borrado" }
  /** Ese `claveEnvio` ya tiene su mensaje y no está pendiente (enviado, fallido o cancelado): no se envía de nuevo. */
  | { enviar: false; motivo: "ya_enviado"; mensajeId: string };

type FilaConversacionBloqueada = {
  estado: string;
  ultimo_mensaje_cliente_at: Date | string | null;
  negocio_id: string;
  borrado_at: Date | string | null;
};

export const CLAVE_ENVIO_MAX = 200;

/**
 * Registra una respuesta del BOT (autor `bot`, estado de envío `pendiente`) y dice si hay que enviarla.
 * Bajo `FOR SHARE` de la conversación: `{ enviar: false, motivo: "humano" }` si una persona la tomó (el bot está pausado),
 * `"fuera_de_ventana"` si pasaron 24 h del último mensaje del cliente y no es una plantilla, `"cliente_borrado"`.
 * Solo se envía por WhatsApp si devuelve `enviar: true`; después, `marcarEstadoEnvio`.
 *
 * Fase 5 · T5 (idempotencia): con `claveEnvio` (única por negocio) un reintento no crea un segundo mensaje: si el mensaje de
 * esa clave sigue `pendiente` devuelve `enviar: true, reanudado: true` (hay que terminar de enviarlo); si ya salió (o falló, o
 * se canceló) devuelve `ya_enviado`. Con `atendidos` (ids de entrantes de esa conversación) los marca atendidos en la MISMA
 * transacción que guarda la respuesta: o queda la respuesta y los entrantes atendidos, o ninguna de las dos cosas.
 */
export async function registrarMensajeSaliente(
  db: Db,
  input: {
    conversacionId: string;
    tipo: TipoSaliente;
    contenido: string;
    ahora: Date;
    claveEnvio?: string;
    atendidos?: string[];
    /**
     * `bot` (por defecto): chat del bot; se bloquea si una persona tiene la conversación. `sistema`: aviso del sistema
     * (link de la seña, confirmación del pago): sale aunque una persona tenga la conversación; mantiene la ventana de
     * 24 h (fuera de ella, solo `plantilla`) y no se escribe a un cliente borrado.
     */
    autor?: "bot" | "sistema";
  },
): Promise<MensajeSalienteResultado> {
  assertUuid(input.conversacionId, "conversacionId");
  if (!["texto", "plantilla", "link_sena"].includes(input.tipo)) {
    invalido("El tipo de un mensaje saliente es texto, plantilla o link_sena");
  }
  const contenido = texto(input.contenido, "contenido", false) as string;
  const ahora = instante(input.ahora, "ahora");
  const clave = input.claveEnvio ?? null;
  if (
    clave !== null &&
    (typeof clave !== "string" || clave.length < 1 || clave.length > CLAVE_ENVIO_MAX)
  ) {
    invalido(`claveEnvio debe ser un texto de 1 a ${CLAVE_ENVIO_MAX} caracteres`);
  }
  const autor = input.autor ?? "bot";
  if (autor !== "bot" && autor !== "sistema")
    invalido("El autor de un saliente automático es bot o sistema");
  const atendidos = (input.atendidos ?? []).map((id) => assertUuid(id, "atendidos"));
  try {
    return await conReintentoDeadlock(() =>
      db.transaction(async (tx) => {
        const r = await tx.execute<FilaConversacionBloqueada>(sql`
          select cv.estado, cv.ultimo_mensaje_cliente_at, cv.negocio_id, c.borrado_at
          from conversacion cv join cliente c on c.id = cv.cliente_id and c.negocio_id = cv.negocio_id
          where cv.id = ${input.conversacionId}
          for share of cv`);
        const f = r.rows[0];
        if (!f)
          throw new ConversacionError(
            "conversacion_no_encontrada",
            "No encontramos esa conversación",
          );
        const marcarAtendidos = async () => {
          if (atendidos.length === 0) return;
          await tx
            .update(schema.mensaje)
            .set({ atendidoAt: ahora })
            .where(
              and(
                eq(schema.mensaje.conversacionId, input.conversacionId),
                eq(schema.mensaje.direccion, "entrante"),
                isNull(schema.mensaje.atendidoAt),
                inArray(schema.mensaje.id, atendidos),
              ),
            );
        };
        const existente = async (): Promise<MensajeSalienteResultado | null> => {
          if (clave === null) return null;
          const e = await tx.execute<{
            id: string;
            conversacion_id: string;
            estado_envio: string | null;
          }>(sql`
            select id, conversacion_id, estado_envio from mensaje
            where negocio_id = ${f.negocio_id} and clave_envio = ${clave}`);
          const m = e.rows[0];
          if (!m) return null;
          if (m.conversacion_id !== input.conversacionId) {
            invalido("claveEnvio ya pertenece a otra conversación");
          }
          await marcarAtendidos();
          return m.estado_envio === "pendiente"
            ? { enviar: true, mensajeId: m.id, reanudado: true }
            : { enviar: false, motivo: "ya_enviado", mensajeId: m.id };
        };
        const previo = await existente();
        if (previo) return previo;
        if (f.borrado_at !== null) return { enviar: false, motivo: "cliente_borrado" } as const;
        if (autor === "bot" && f.estado !== "bot")
          return { enviar: false, motivo: "humano" } as const;
        if (
          input.tipo !== "plantilla" &&
          !ventanaAbierta(aFecha(f.ultimo_mensaje_cliente_at), ahora)
        ) {
          return { enviar: false, motivo: "fuera_de_ventana" } as const;
        }
        const ins = await tx.execute<{ id: string }>(sql`
          insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, estado_envio, clave_envio, creado_at)
          values (${input.conversacionId}, ${f.negocio_id}, 'saliente', ${autor}, ${input.tipo}, ${contenido}, 'pendiente', ${clave}, ${ahora})
          on conflict (negocio_id, clave_envio) do nothing
          returning id`);
        const id = ins.rows[0]?.id;
        if (!id) {
          // Un reintento simultáneo con la misma clave ganó la carrera: devuelve lo suyo.
          const otro = await existente();
          if (otro) return otro;
          throw new Error("el insert del mensaje no devolvió la fila");
        }
        await marcarAtendidos();
        return { enviar: true, mensajeId: id } as const;
      }),
    );
  } catch (error) {
    if (constraintDe(error) === "mensaje_bot_pausado") return { enviar: false, motivo: "humano" };
    if (constraintDe(error) === "mensaje_fuera_de_ventana") {
      return { enviar: false, motivo: "fuera_de_ventana" };
    }
    throw traducirError(error);
  }
}

/** La ventana está abierta mientras no pasen 24 h completas desde el último mensaje del cliente. */
function ventanaAbierta(ultimo: Date | null, ahora: Date): boolean {
  return ventanaAbiertaCore({ ultimoMensajeClienteEn: ultimo, ahora });
}

const ESTADOS_ENVIO_FINALES: readonly string[] = [
  "enviado",
  "entregado",
  "leido",
  "fallido",
  "cancelado",
];

/**
 * Worker: registra lo que pasó con un mensaje saliente (`enviado`… `fallido`, `cancelado`) y, la primera vez, el id de
 * WhatsApp con el que Meta reportará sus estados. Cambiar un id ya guardado es `datos_invalidos`.
 */
export async function marcarEstadoEnvio(
  db: Db,
  input: { mensajeId: string; estado: EstadoEnvio; waMessageId?: string },
): Promise<void> {
  assertUuid(input.mensajeId, "mensajeId");
  if (!ESTADOS_ENVIO_FINALES.includes(input.estado)) {
    invalido("El estado de envío debe ser enviado, entregado, leido, fallido o cancelado");
  }
  const wa = input.waMessageId === undefined ? undefined : waId(input.waMessageId);
  try {
    await db.transaction(async (tx) => {
      const filas = await tx
        .update(schema.mensaje)
        .set({ estadoEnvio: input.estado, ...(wa === undefined ? {} : { waMessageId: wa }) })
        .where(
          and(eq(schema.mensaje.id, input.mensajeId), eq(schema.mensaje.direccion, "saliente")),
        )
        .returning({ id: schema.mensaje.id });
      if (filas.length === 0) {
        throw new ConversacionError("mensaje_no_encontrado", "No encontramos ese mensaje");
      }
    });
  } catch (error) {
    const code = sqlstateDe(error);
    if (code === "23514" || code === "23505") {
      throw new ConversacionError(
        "datos_invalidos",
        "El cambio de estado del mensaje no es válido",
      );
    }
    throw traducirError(error);
  }
}

export interface MensajeVista {
  id: string;
  direccion: "entrante" | "saliente";
  autor: "cliente" | "bot" | "persona" | "sistema";
  tipo: string;
  /** `null`: audio sin transcribir o cliente borrado. */
  contenido: string | null;
  estadoEnvio: string | null;
  usuarioId: string | null;
  creadoAt: Date;
}

type FilaMensaje = {
  id: string;
  direccion: "entrante" | "saliente";
  autor: "cliente" | "bot" | "persona" | "sistema";
  tipo: string;
  contenido: string | null;
  estado_envio: string | null;
  usuario_id: string | null;
  creado_at: Date | string;
};

const aMensaje = (f: FilaMensaje): MensajeVista => ({
  id: f.id,
  direccion: f.direccion,
  autor: f.autor,
  tipo: f.tipo,
  contenido: f.contenido,
  estadoEnvio: f.estado_envio,
  usuarioId: f.usuario_id,
  creadoAt: aFecha(f.creado_at) as Date,
});

async function ultimosMensajes(
  tx: Db,
  conversacionId: string,
  limite: number,
): Promise<MensajeVista[]> {
  const r = await tx.execute<FilaMensaje>(sql`
    select id, direccion, autor, tipo, contenido, estado_envio, usuario_id, creado_at
    from (
      select id, orden, direccion, autor, tipo, contenido, estado_envio, usuario_id, creado_at
      from mensaje where conversacion_id = ${conversacionId} order by orden desc limit ${limite}
    ) t order by orden asc`);
  return r.rows.map(aMensaje);
}

function limiteAcotado(valor: number | undefined, defecto: number, max: number): number {
  return Math.min(Math.max(Math.trunc(valor ?? defecto), 1), max);
}

/** Worker: los últimos `limite` mensajes (hasta 200) de una conversación, del más viejo al más nuevo (historial del bot). */
export async function listarMensajesRecientes(
  db: Db,
  input: { conversacionId: string; limite?: number },
): Promise<MensajeVista[]> {
  assertUuid(input.conversacionId, "conversacionId");
  return db.transaction((tx) =>
    ultimosMensajes(tx, input.conversacionId, limiteAcotado(input.limite, 30, 200)),
  );
}

// ---------------------------------------------------------------------------
// Transiciones de estado (derivar / tomar / devolver)
// ---------------------------------------------------------------------------

export interface EstadoConversacion {
  conversacionId: string;
  estado: ConversacionEstado;
  tomadaPor: string | null;
  derivadaAt: Date | null;
  derivadaMotivo: string | null;
  /** `false` si ya estaba así (llamada repetida). */
  cambio: boolean;
}

type FilaEstado = {
  id: string;
  estado: ConversacionEstado;
  tomada_por: string | null;
  derivada_at: Date | string | null;
  derivada_motivo: string | null;
};

const aEstado = (f: FilaEstado, cambio: boolean): EstadoConversacion => ({
  conversacionId: f.id,
  estado: f.estado,
  tomadaPor: f.tomada_por,
  derivadaAt: aFecha(f.derivada_at),
  derivadaMotivo: f.derivada_motivo,
  cambio,
});

/** Bloquea la fila (FOR UPDATE) de una conversación viva (cliente no borrado) del negocio visible para quien llama. */
async function bloquearConversacion(
  tx: Db,
  conversacionId: string,
  negocioId?: string,
): Promise<FilaEstado> {
  const r = await tx.execute<FilaEstado>(sql`
    select cv.id, cv.estado, cv.tomada_por, cv.derivada_at, cv.derivada_motivo
    from conversacion cv join cliente c on c.id = cv.cliente_id and c.negocio_id = cv.negocio_id
    where cv.id = ${conversacionId} and c.borrado_at is null
      ${negocioId === undefined ? sql`` : sql`and cv.negocio_id = ${negocioId}`}
    for update of cv`);
  const f = r.rows[0];
  if (!f)
    throw new ConversacionError("conversacion_no_encontrada", "No encontramos esa conversación");
  return f;
}

/**
 * Worker (el bot): pasa la conversación a `humano` con un `motivo` (código corto `[a-z0-9_]`, nunca texto del cliente).
 * Idempotente: si ya está en `humano` devuelve `cambio: false` sin pisar el motivo original. Desde ese momento el
 * bot no escribe (ver el guard de `registrarMensajeSaliente`) hasta que una persona la devuelva.
 */
export async function derivarConversacion(
  db: Db,
  input: { conversacionId: string; motivo: string; ahora: Date },
): Promise<EstadoConversacion> {
  assertUuid(input.conversacionId, "conversacionId");
  if (typeof input.motivo !== "string" || !MOTIVO_REGEX.test(input.motivo)) {
    invalido("El motivo es un código corto (a-z, 0-9 y _, hasta 100 caracteres)");
  }
  const ahora = instante(input.ahora, "ahora");
  try {
    return await conReintentoDeadlock(() =>
      db.transaction(async (tx) => {
        const f = await bloquearConversacion(tx, input.conversacionId);
        if (f.estado === "humano") return aEstado(f, false);
        await tx
          .update(schema.conversacion)
          .set({ estado: "humano", derivadaAt: ahora, derivadaMotivo: input.motivo })
          .where(eq(schema.conversacion.id, input.conversacionId));
        return aEstado(
          { ...f, estado: "humano", derivada_at: ahora, derivada_motivo: input.motivo },
          true,
        );
      }),
    );
  } catch (error) {
    throw traducirError(error);
  }
}

/**
 * Panel: una persona toma la conversación (desde `bot` o derivada y sin dueño): pasa a `humano` con ella como dueña.
 * Si ya la tiene otra persona → `ya_tomada`; si ya la tiene quien llama, es idempotente (`cambio: false`).
 */
export async function tomarConversacion(
  db: Db,
  ctx: TenantContext,
  input: { conversacionId: string; ahora: Date },
): Promise<EstadoConversacion> {
  assertUuid(input.conversacionId, "conversacionId");
  const ahora = instante(input.ahora, "ahora");
  try {
    return await withTenant(db, ctx, async (tx) => {
      const f = await bloquearConversacion(tx, input.conversacionId, ctx.negocioId);
      if (f.estado === "humano") {
        if (f.tomada_por === ctx.usuarioId) return aEstado(f, false);
        if (f.tomada_por !== null) {
          throw new ConversacionError("ya_tomada", "Otra persona ya tomó esta conversación.");
        }
        await tx
          .update(schema.conversacion)
          .set({ tomadaPor: ctx.usuarioId })
          .where(eq(schema.conversacion.id, input.conversacionId));
        return aEstado({ ...f, tomada_por: ctx.usuarioId }, true);
      }
      await tx
        .update(schema.conversacion)
        .set({
          estado: "humano",
          tomadaPor: ctx.usuarioId,
          derivadaAt: ahora,
          derivadaMotivo: "tomada_manual",
        })
        .where(eq(schema.conversacion.id, input.conversacionId));
      return aEstado(
        {
          ...f,
          estado: "humano",
          tomada_por: ctx.usuarioId,
          derivada_at: ahora,
          derivada_motivo: "tomada_manual",
        },
        true,
      );
    });
  } catch (error) {
    throw traducirError(error);
  }
}

/** Panel: devuelve la conversación al bot (limpia derivación y dueño). Si ya está en `bot` → `ya_en_bot`. */
export async function devolverAlBot(
  db: Db,
  ctx: TenantContext,
  input: { conversacionId: string },
): Promise<EstadoConversacion> {
  assertUuid(input.conversacionId, "conversacionId");
  try {
    return await withTenant(db, ctx, async (tx) => {
      const f = await bloquearConversacion(tx, input.conversacionId, ctx.negocioId);
      if (f.estado === "bot")
        throw new ConversacionError("ya_en_bot", "La conversación ya la atiende el bot.");
      await tx
        .update(schema.conversacion)
        .set({ estado: "bot", derivadaAt: null, derivadaMotivo: null, tomadaPor: null })
        .where(eq(schema.conversacion.id, input.conversacionId));
      return aEstado(
        { ...f, estado: "bot", tomada_por: null, derivada_at: null, derivada_motivo: null },
        true,
      );
    });
  } catch (error) {
    throw traducirError(error);
  }
}

/**
 * Panel: una persona contesta (autor `persona`, texto, `pendiente` de envío). Solo con la conversación en `humano`
 * (`no_esta_en_humano`) y dentro de la ventana de 24 h (`fuera_de_ventana`: hace falta una plantilla). Cualquier
 * miembro puede contestar una conversación en `humano`.
 */
export async function responderComoPersona(
  db: Db,
  ctx: TenantContext,
  input: { conversacionId: string; contenido: string; ahora: Date },
): Promise<{ mensajeId: string }> {
  assertUuid(input.conversacionId, "conversacionId");
  const contenido = texto(
    typeof input.contenido === "string" ? input.contenido.trim() : input.contenido,
    "contenido",
    false,
  ) as string;
  const ahora = instante(input.ahora, "ahora");
  try {
    return await withTenant(db, ctx, async (tx) => {
      const r = await tx.execute<FilaConversacionBloqueada>(sql`
        select cv.estado, cv.ultimo_mensaje_cliente_at, cv.negocio_id, c.borrado_at
        from conversacion cv join cliente c on c.id = cv.cliente_id and c.negocio_id = cv.negocio_id
        where cv.id = ${input.conversacionId} and cv.negocio_id = ${ctx.negocioId}
        for share of cv`);
      const f = r.rows[0];
      if (!f || f.borrado_at !== null) {
        throw new ConversacionError(
          "conversacion_no_encontrada",
          "No encontramos esa conversación",
        );
      }
      if (f.estado !== "humano") {
        throw new ConversacionError(
          "no_esta_en_humano",
          "Tomá la conversación antes de contestar.",
        );
      }
      if (!ventanaAbierta(aFecha(f.ultimo_mensaje_cliente_at), ahora)) {
        throw new ConversacionError(
          "fuera_de_ventana",
          "Pasaron más de 24 horas desde el último mensaje del cliente: solo se puede enviar una plantilla.",
        );
      }
      const ins = await tx.execute<{ id: string }>(sql`
        insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, usuario_id, estado_envio, creado_at)
        values (${input.conversacionId}, ${ctx.negocioId}, 'saliente', 'persona', 'texto', ${contenido}, ${ctx.usuarioId}, 'pendiente', ${ahora})
        returning id`);
      const id = ins.rows[0]?.id;
      if (!id) throw new Error("el insert del mensaje no devolvió la fila");
      return { mensajeId: id };
    });
  } catch (error) {
    if (constraintDe(error) === "mensaje_fuera_de_ventana") {
      throw new ConversacionError(
        "fuera_de_ventana",
        "Pasaron más de 24 horas desde el último mensaje del cliente: solo se puede enviar una plantilla.",
      );
    }
    if (constraintDe(error) === "mensaje_persona_requiere_humano") {
      throw new ConversacionError("no_esta_en_humano", "Tomá la conversación antes de contestar.");
    }
    throw traducirError(error);
  }
}

// ---------------------------------------------------------------------------
// Bandeja (panel)
// ---------------------------------------------------------------------------

export interface ConversacionResumen {
  id: string;
  clienteId: string;
  clienteTelefono: string;
  clienteNombre: string | null;
  estado: ConversacionEstado;
  derivadaAt: Date | null;
  derivadaMotivo: string | null;
  tomadaPor: string | null;
  ultimoMensajeClienteAt: Date | null;
  ultimoMensaje: {
    contenido: string | null;
    direccion: "entrante" | "saliente";
    autor: "cliente" | "bot" | "persona" | "sistema";
    tipo: string;
    creadoAt: Date;
  } | null;
}

type FilaResumen = FilaEstado & {
  cliente_id: string;
  telefono: string;
  nombre: string | null;
  ultimo_mensaje_cliente_at: Date | string | null;
  u_contenido: string | null;
  u_direccion: "entrante" | "saliente" | null;
  u_autor: "cliente" | "bot" | "persona" | "sistema" | null;
  u_tipo: string | null;
  u_creado_at: Date | string | null;
};

const aResumen = (f: FilaResumen): ConversacionResumen => ({
  id: f.id,
  clienteId: f.cliente_id,
  clienteTelefono: f.telefono,
  clienteNombre: f.nombre,
  estado: f.estado,
  derivadaAt: aFecha(f.derivada_at),
  derivadaMotivo: f.derivada_motivo,
  tomadaPor: f.tomada_por,
  ultimoMensajeClienteAt: aFecha(f.ultimo_mensaje_cliente_at),
  ultimoMensaje:
    f.u_direccion === null || f.u_autor === null || f.u_tipo === null
      ? null
      : {
          contenido: f.u_contenido,
          direccion: f.u_direccion,
          autor: f.u_autor,
          tipo: f.u_tipo,
          creadoAt: aFecha(f.u_creado_at) as Date,
        },
});

const COLUMNAS_RESUMEN = sql`
  cv.id, cv.cliente_id, c.telefono, c.nombre, cv.estado, cv.derivada_at, cv.derivada_motivo, cv.tomada_por,
  cv.ultimo_mensaje_cliente_at, u.contenido as u_contenido, u.direccion as u_direccion, u.autor as u_autor,
  u.tipo as u_tipo, u.creado_at as u_creado_at`;
const DESDE_RESUMEN = sql`
  from conversacion cv
  join cliente c on c.id = cv.cliente_id and c.negocio_id = cv.negocio_id
  left join lateral (
    select m.contenido, m.direccion, m.autor, m.tipo, m.creado_at
    from mensaje m where m.conversacion_id = cv.id order by m.orden desc limit 1
  ) u on true`;

/** Bandeja del negocio activo (cualquier miembro): la actividad más reciente primero; sin clientes borrados. */
export async function listarConversaciones(
  db: Db,
  ctx: TenantContext,
  opciones: { estado?: ConversacionEstado; limite?: number },
): Promise<ConversacionResumen[]> {
  const limite = limiteAcotado(opciones.limite, 50, 200);
  if (opciones.estado !== undefined && opciones.estado !== "bot" && opciones.estado !== "humano") {
    invalido("El estado debe ser bot o humano");
  }
  return withTenant(db, ctx, async (tx) => {
    const r = await tx.execute<FilaResumen>(sql`
      select ${COLUMNAS_RESUMEN} ${DESDE_RESUMEN}
      where cv.negocio_id = ${ctx.negocioId} and c.borrado_at is null
        ${opciones.estado === undefined ? sql`` : sql`and cv.estado = ${opciones.estado}`}
      order by u.creado_at desc nulls last, cv.id
      limit ${limite}`);
    return r.rows.map(aResumen);
  });
}

export interface ConversacionDetalle extends ConversacionResumen {
  /** Los últimos mensajes, del más viejo al más nuevo. */
  mensajes: MensajeVista[];
}

/** Una conversación del negocio activo con sus últimos mensajes (50 por defecto); otro negocio o cliente borrado → `null`. */
export async function obtenerConversacion(
  db: Db,
  ctx: TenantContext,
  conversacionId: string,
  opciones: { limiteMensajes?: number },
): Promise<ConversacionDetalle | null> {
  assertUuid(conversacionId, "conversacionId");
  const limite = limiteAcotado(opciones.limiteMensajes, 50, 200);
  return withTenant(db, ctx, async (tx) => {
    const r = await tx.execute<FilaResumen>(sql`
      select ${COLUMNAS_RESUMEN} ${DESDE_RESUMEN}
      where cv.id = ${conversacionId} and cv.negocio_id = ${ctx.negocioId} and c.borrado_at is null`);
    const f = r.rows[0];
    if (!f) return null;
    return { ...aResumen(f), mensajes: await ultimosMensajes(tx, conversacionId, limite) };
  });
}
