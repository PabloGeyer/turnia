import { normalizarTelefonoAR } from "@turnia/core";
import { and, desc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { sqlstateDe, type TenantContext } from "./reservas.js";
import * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 5 · T2 (S9): clientes del negocio. El cliente se identifica por su número E.164 DENTRO de cada negocio.
 *
 *   - Worker (sin tenant, `db` conectado con el login de `turnia_worker`): `obtenerOCrearCliente`.
 *   - Panel (`turnia_app` bajo `withTenant`): `obtenerOCrearClienteDelNegocio`, `leerCliente`, `listarClientes`,
 *     `actualizarNombreCliente` (cualquier miembro) y `borrarCliente` (solo owners).
 *
 * Borrado a pedido (Ley 25.326): `borrarCliente` ANONIMIZA, no borra la fila. Ver README ("Clientes y conversaciones").
 */

export type Cliente = typeof schema.cliente.$inferSelect;

/** Marcas fijas (no reversibles) que reemplazan nombre y teléfono en los turnos de un cliente borrado. */
export const CLIENTE_ELIMINADO_NOMBRE = "Cliente eliminado";
export const CLIENTE_ELIMINADO_TELEFONO = "eliminado";
export const CLIENTE_NOMBRE_MAX = 100;

export type ClienteCodigo =
  | "datos_invalidos"
  | "cliente_no_encontrado"
  /** Solo un owner del negocio puede borrar a un cliente. */
  | "solo_owner"
  /** La base rechazó la operación por permisos (p. ej. no es miembro del negocio activo). */
  | "sin_acceso"
  | "error_base";

/** Expected failure of a cliente operation. `codigo` is stable; `message` is Spanish and never carries SQL or phone numbers. */
export class ClienteError extends Error {
  constructor(
    readonly codigo: ClienteCodigo,
    message: string,
  ) {
    super(message);
    this.name = "ClienteError";
  }
}

export function traducirErrorCliente(error: unknown): unknown {
  if (error instanceof ClienteError) return error;
  const code = sqlstateDe(error);
  if (code === "42501") return new ClienteError("sin_acceso", "No tenés acceso a ese cliente.");
  const message = error instanceof Error ? error.message : "";
  if ((code !== undefined && /^[0-9A-Z]{5}$/.test(code)) || message.startsWith("Failed query")) {
    return new ClienteError("error_base", "No pudimos guardar el cliente. Probá de nuevo.");
  }
  return error;
}

/**
 * E.164 as stored: Argentine numbers in any common spelling go through core's `normalizarTelefonoAR` (one canonical
 * `+549…` per person); any other country must already be E.164 ("+" and 8–15 digits, no leading zero), which is
 * exactly what the `cliente_telefono_check` constraint accepts.
 */
export function validarTelefonoE164(valor: unknown): string | null {
  if (typeof valor !== "string") return null;
  const ar = normalizarTelefonoAR(valor);
  if (ar.ok) return ar.e164;
  const t = valor.trim();
  return /^\+[1-9][0-9]{7,14}$/.test(t) ? t : null;
}

function tieneControl(valor: string): boolean {
  for (let i = 0; i < valor.length; i++) {
    const c = valor.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

/** `undefined`/`null`/blank → null; otherwise a trimmed name of up to 100 characters without control characters. */
export function validarNombreOpcional(valor: unknown): string | null {
  if (valor === undefined || valor === null) return null;
  if (typeof valor !== "string") {
    throw new ClienteError("datos_invalidos", "El nombre debe ser texto");
  }
  const n = valor.trim();
  if (n.length === 0) return null;
  if (n.length > CLIENTE_NOMBRE_MAX || tieneControl(n)) {
    throw new ClienteError(
      "datos_invalidos",
      `El nombre admite hasta ${CLIENTE_NOMBRE_MAX} caracteres, sin caracteres de control`,
    );
  }
  return n;
}

function validarInstante(valor: unknown, campo: string): Date {
  if (!(valor instanceof Date) || Number.isNaN(valor.getTime())) {
    throw new ClienteError("datos_invalidos", `${campo} debe ser un instante válido`);
  }
  return valor;
}

/** `execute` returns raw driver values: timestamptz may arrive as text. */
export function aFecha(valor: unknown): Date | null {
  if (valor === null || valor === undefined) return null;
  return valor instanceof Date ? valor : new Date(valor as string);
}

type FilaCliente = {
  id: string;
  negocio_id: string;
  telefono: string | null;
  nombre: string | null;
  creado_at: Date | string;
  ultimo_contacto_at: Date | string;
  borrado_at: Date | string | null;
  creado?: boolean;
};

function aCliente(f: FilaCliente): Cliente {
  return {
    id: f.id,
    negocioId: f.negocio_id,
    telefono: f.telefono,
    nombre: f.nombre,
    creadoAt: aFecha(f.creado_at) as Date,
    ultimoContactoAt: aFecha(f.ultimo_contacto_at) as Date,
    borradoAt: aFecha(f.borrado_at),
  };
}

/**
 * Inserts or finds the cliente of (negocio, teléfono) inside an open transaction. Idempotent under concurrency:
 * `ON CONFLICT` serializes two inserts of the same number (the second waits for the first and then updates it),
 * so exactly one row exists and exactly one caller gets `creado: true`. Never overwrites an existing name.
 * `moverContacto` (worker): also moves `ultimo_contacto_at` forward (never back); the panel role has no UPDATE
 * grant on that column.
 */
export async function upsertClienteEnTx(
  tx: Db,
  input: { negocioId: string; telefono: string; nombre: string | null; ahora: Date },
  moverContacto: boolean,
): Promise<{ cliente: Cliente; creado: boolean }> {
  const { negocioId, telefono, nombre, ahora } = input;
  const actualizar = moverContacto
    ? sql`nombre = coalesce(cliente.nombre, excluded.nombre),
          ultimo_contacto_at = greatest(cliente.ultimo_contacto_at, excluded.ultimo_contacto_at)`
    : sql`nombre = coalesce(cliente.nombre, excluded.nombre)`;
  const r = await tx.execute<FilaCliente>(sql`
    insert into cliente (negocio_id, telefono, nombre, creado_at, ultimo_contacto_at)
    values (${negocioId}, ${telefono}, ${nombre}, ${ahora}, ${ahora})
    on conflict (negocio_id, telefono) do update set ${actualizar}
    returning id, negocio_id, telefono, nombre, creado_at, ultimo_contacto_at, borrado_at, (xmax = 0) as creado`);
  const f = r.rows[0];
  if (!f) throw new Error("el upsert del cliente no devolvió la fila");
  return { cliente: aCliente(f), creado: f.creado === true };
}

export interface EntradaCliente {
  telefono: string;
  nombre?: string | null;
  ahora: Date;
}

function validarEntrada(input: EntradaCliente): {
  telefono: string;
  nombre: string | null;
  ahora: Date;
} {
  const telefono = validarTelefonoE164(input?.telefono);
  if (telefono === null) {
    throw new ClienteError(
      "datos_invalidos",
      "El teléfono debe estar en formato internacional E.164 (por ejemplo +5491155550000)",
    );
  }
  return {
    telefono,
    nombre: validarNombreOpcional(input.nombre),
    ahora: validarInstante(input.ahora, "ahora"),
  };
}

/**
 * Worker: devuelve al cliente de ese número en ese negocio, creándolo si no existe. Idempotente y seguro
 * bajo concurrencia (diez llamadas simultáneas para un número nuevo crean una sola fila).
 */
export async function obtenerOCrearCliente(
  db: Db,
  input: EntradaCliente & { negocioId: string },
): Promise<{ cliente: Cliente; creado: boolean }> {
  assertUuid(input.negocioId, "negocioId");
  const v = validarEntrada(input);
  try {
    return await db.transaction((tx) =>
      upsertClienteEnTx(tx, { negocioId: input.negocioId, ...v }, true),
    );
  } catch (error) {
    throw traducirErrorCliente(error);
  }
}

/** Panel: lo mismo para un miembro del negocio activo (RLS: otro negocio o no miembro → `sin_acceso`). */
export async function obtenerOCrearClienteDelNegocio(
  db: Db,
  ctx: TenantContext,
  input: EntradaCliente,
): Promise<{ cliente: Cliente; creado: boolean }> {
  const v = validarEntrada(input);
  try {
    return await withTenant(db, ctx, (tx) =>
      upsertClienteEnTx(tx, { negocioId: ctx.negocioId, ...v }, false),
    );
  } catch (error) {
    throw traducirErrorCliente(error);
  }
}

/** Un cliente del negocio activo (también uno borrado, con teléfono y nombre en `null`); otro negocio → `null`. */
export async function leerCliente(
  db: Db,
  ctx: TenantContext,
  clienteId: string,
): Promise<Cliente | null> {
  assertUuid(clienteId, "clienteId");
  return withTenant(db, ctx, async (tx) => {
    const [f] = await tx
      .select()
      .from(schema.cliente)
      .where(and(eq(schema.cliente.id, clienteId), eq(schema.cliente.negocioId, ctx.negocioId)));
    return f ?? null;
  });
}

/** Clientes del negocio activo sin borrar, del contacto más reciente al más viejo (hasta 200). */
export async function listarClientes(
  db: Db,
  ctx: TenantContext,
  opciones: { limite?: number; busqueda?: string },
): Promise<Cliente[]> {
  const limite = Math.min(Math.max(Math.trunc(opciones.limite ?? 50), 1), 200);
  const busqueda = opciones.busqueda?.trim();
  const patron = busqueda ? `%${busqueda.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  return withTenant(db, ctx, (tx) =>
    tx
      .select()
      .from(schema.cliente)
      .where(
        and(
          eq(schema.cliente.negocioId, ctx.negocioId),
          sql`${schema.cliente.borradoAt} IS NULL`,
          patron
            ? sql`(${schema.cliente.nombre} ILIKE ${patron} OR ${schema.cliente.telefono} ILIKE ${patron})`
            : undefined,
        ),
      )
      .orderBy(desc(schema.cliente.ultimoContactoAt), desc(schema.cliente.id))
      .limit(limite),
  );
}

/** Cambia el nombre de un cliente sin borrar del negocio activo (cualquier miembro). */
export async function actualizarNombreCliente(
  db: Db,
  ctx: TenantContext,
  input: { clienteId: string; nombre: string },
): Promise<void> {
  assertUuid(input.clienteId, "clienteId");
  const nombre = validarNombreOpcional(input.nombre);
  if (nombre === null) throw new ClienteError("datos_invalidos", "El nombre no puede estar vacío");
  try {
    await withTenant(db, ctx, async (tx) => {
      const filas = await tx
        .update(schema.cliente)
        .set({ nombre })
        .where(
          and(
            eq(schema.cliente.id, input.clienteId),
            eq(schema.cliente.negocioId, ctx.negocioId),
            sql`${schema.cliente.borradoAt} IS NULL`,
          ),
        )
        .returning({ id: schema.cliente.id });
      if (filas.length === 0) {
        throw new ClienteError("cliente_no_encontrado", "No encontramos ese cliente");
      }
    });
  } catch (error) {
    throw traducirErrorCliente(error);
  }
}

export interface ClienteBorrado {
  clienteId: string;
  /** `true` si ya estaba borrado: no se tocó nada. */
  yaBorrado: boolean;
  /** Turnos del cliente cuyo nombre y teléfono pasaron a las marcas fijas. */
  turnosAnonimizados: number;
  /** De esos, los que siguen activos (pendiente de seña o reservados) y todavía no empezaron: avisar al owner. */
  turnosFuturosActivos: number;
  /** Mensajes de la conversación cuyo contenido se borró. */
  mensajesBorrados: number;
}

/**
 * Borra a un cliente a pedido (S9, Ley 25.326). SOLO un owner del negocio; en UNA transacción:
 *
 *   BORRA   `cliente.telefono` y `cliente.nombre` (NULL, con `borrado_at`);
 *           `turno.cliente_nombre` / `turno.cliente_telefono` de sus turnos (marcas fijas, irreversibles);
 *           `mensaje.contenido` de toda su conversación (NULL) y `mensaje.wa_message_id` (reemplazado por su hash
 *           SHA-256: el id de Meta codifica el número del cliente; el hash conserva la idempotencia de reentregas).
 *   CONSERVA la fila de `cliente` (los turnos la referencian), los turnos (horario, servicio, profesional, precio,
 *           seña, estado), los `pago` (no tienen datos personales: importes e ids de Mercado Pago, necesarios para
 *           la contabilidad y los reembolsos), la fila de `conversacion` y los metadatos de cada `mensaje`
 *           (dirección, autor, tipo, instante, estado de envío).
 *
 * Idempotente. El mismo número que vuelva a escribir entra como un cliente NUEVO. Los turnos futuros no se cancelan
 * (se informan en `turnosFuturosActivos`). Quien llama borra además cualquier copia fuera de la base (audios, logs).
 */
export async function borrarCliente(
  db: Db,
  ctx: TenantContext,
  input: { clienteId: string; ahora: Date },
): Promise<ClienteBorrado> {
  assertUuid(input.clienteId, "clienteId");
  const ahora = validarInstante(input.ahora, "ahora");
  try {
    return await withTenant(db, ctx, async (tx) => {
      const [actual] = await tx
        .select({ borradoAt: schema.cliente.borradoAt })
        .from(schema.cliente)
        .where(
          and(eq(schema.cliente.id, input.clienteId), eq(schema.cliente.negocioId, ctx.negocioId)),
        );
      if (!actual) throw new ClienteError("cliente_no_encontrado", "No encontramos ese cliente");
      const esOwner = await tx.execute<{ ok: boolean }>(
        sql`select public.es_owner(${ctx.negocioId}::uuid) as ok`,
      );
      if (esOwner.rows[0]?.ok !== true) {
        throw new ClienteError(
          "solo_owner",
          "Solo un owner del negocio puede borrar a un cliente.",
        );
      }
      const yaBorrado: ClienteBorrado = {
        clienteId: input.clienteId,
        yaBorrado: true,
        turnosAnonimizados: 0,
        turnosFuturosActivos: 0,
        mensajesBorrados: 0,
      };
      if (actual.borradoAt !== null) return yaBorrado;

      // 1. El cliente primero: los guards de turno y mensaje exigen que ya figure borrado.
      const marcados = await tx
        .update(schema.cliente)
        .set({ borradoAt: ahora, telefono: null, nombre: null })
        .where(
          and(
            eq(schema.cliente.id, input.clienteId),
            eq(schema.cliente.negocioId, ctx.negocioId),
            sql`${schema.cliente.borradoAt} IS NULL`,
          ),
        )
        .returning({ id: schema.cliente.id });
      // Otro borrado simultáneo ganó (esperamos su commit): ya está hecho.
      if (marcados.length === 0) return yaBorrado;

      // 2. Turnos: marcas fijas en vez de nombre y teléfono.
      const turnos = await tx
        .update(schema.turno)
        .set({
          clienteNombre: CLIENTE_ELIMINADO_NOMBRE,
          clienteTelefono: CLIENTE_ELIMINADO_TELEFONO,
        })
        .where(
          and(
            eq(schema.turno.clienteId, input.clienteId),
            eq(schema.turno.negocioId, ctx.negocioId),
          ),
        )
        .returning({ estado: schema.turno.estado, inicio: schema.turno.inicio });
      const turnosFuturosActivos = turnos.filter(
        (t) =>
          (t.estado === "pendiente_sena" || t.estado === "reservado") &&
          t.inicio.getTime() > ahora.getTime(),
      ).length;

      // 3. Mensajes: sin contenido y con el id de WhatsApp reemplazado por su hash.
      const mensajes = await tx.execute(sql`
        update mensaje m set
          contenido = null,
          wa_message_id = case
            when m.wa_message_id is null or m.wa_message_id like 'sha256:%' then m.wa_message_id
            else 'sha256:' || encode(sha256(convert_to(m.wa_message_id, 'UTF8')), 'hex')
          end
        from conversacion cv
        where m.conversacion_id = cv.id and m.negocio_id = cv.negocio_id
          and cv.cliente_id = ${input.clienteId} and cv.negocio_id = ${ctx.negocioId}
        returning m.id`);

      return {
        clienteId: input.clienteId,
        yaBorrado: false,
        turnosAnonimizados: turnos.length,
        turnosFuturosActivos,
        mensajesBorrados: mensajes.rows.length,
      };
    });
  } catch (error) {
    throw traducirErrorCliente(error);
  }
}
