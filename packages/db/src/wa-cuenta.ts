import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { aFecha } from "./clientes.js";
import { sqlstateDe, type TenantContext } from "./reservas.js";
import * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Cuenta de WhatsApp Business del negocio (`wa_cuenta`, 1:1). Como `mp_cuenta`: el token llega YA CIFRADO
 * (AES-256-GCM en el código de la app: la base nunca lo ve en claro ni valida su formato, solo que no esté vacío),
 * solo lo ven los owners del negocio activo y el worker, y al staff le llega "conectado / no conectado".
 */

export type WaCuentaCodigo =
  | "datos_invalidos"
  /** Solo un owner del negocio activo conecta, cambia o desconecta la cuenta. */
  | "solo_owner"
  /** Ese número de WhatsApp ya está conectado a otro negocio (un número pertenece a un solo negocio). */
  | "numero_en_uso"
  | "error_base";

export class WaCuentaError extends Error {
  constructor(
    readonly codigo: WaCuentaCodigo,
    message: string,
  ) {
    super(message);
    this.name = "WaCuentaError";
  }
}

export interface WaCuentaNueva {
  /** Id numérico del número en la Cloud API de Meta. */
  phoneNumberId: string;
  wabaId: string;
  /** Número visible para el staff ("+54 9 11 5555-0000"). */
  displayPhone: string;
  /** Texto cifrado opaco (nunca el token en claro). */
  accessTokenCifrado: string;
}

const ID_REGEX = /^[0-9]{1,32}$/;

function validar(c: WaCuentaNueva): WaCuentaNueva {
  const displayPhone = typeof c?.displayPhone === "string" ? c.displayPhone.trim() : "";
  const token = c?.accessTokenCifrado;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters on purpose
  const control = /[\u0000-\u001f\u007f]/;
  if (
    typeof c?.phoneNumberId !== "string" ||
    !ID_REGEX.test(c.phoneNumberId) ||
    typeof c.wabaId !== "string" ||
    !ID_REGEX.test(c.wabaId) ||
    displayPhone.length < 1 ||
    displayPhone.length > 32 ||
    control.test(displayPhone) ||
    typeof token !== "string" ||
    token.length < 1 ||
    token.length > 4096
  ) {
    throw new WaCuentaError(
      "datos_invalidos",
      "Datos de la cuenta de WhatsApp inválidos (ids numéricos, número visible de hasta 32 caracteres, token cifrado no vacío).",
    );
  }
  return {
    phoneNumberId: c.phoneNumberId,
    wabaId: c.wabaId,
    displayPhone,
    accessTokenCifrado: token,
  };
}

function traducir(error: unknown): unknown {
  if (error instanceof WaCuentaError) return error;
  const code = sqlstateDe(error);
  if (code === "42501")
    return new WaCuentaError("solo_owner", "Solo un owner del negocio puede conectar WhatsApp.");
  if (code === "23505") {
    return new WaCuentaError(
      "numero_en_uso",
      "Ese número de WhatsApp ya está conectado a otro negocio.",
    );
  }
  const message = error instanceof Error ? error.message : "";
  if ((code !== undefined && /^[0-9A-Z]{5}$/.test(code)) || message.startsWith("Failed query")) {
    return new WaCuentaError(
      "error_base",
      "No pudimos guardar la cuenta de WhatsApp. Probá de nuevo.",
    );
  }
  return error;
}

/** Alta o reemplazo de la cuenta del negocio (1:1). Owners; el staff y otros negocios reciben `solo_owner`. */
export async function conectarWaCuenta(
  db: Db,
  ctx: TenantContext,
  cuenta: WaCuentaNueva,
): Promise<void> {
  const v = validar(cuenta);
  try {
    await withTenant(db, ctx, async (tx) => {
      const valores = { ...v, conectadoAt: new Date() };
      await tx
        .insert(schema.waCuenta)
        .values({ negocioId: ctx.negocioId, ...valores })
        .onConflictDoUpdate({ target: schema.waCuenta.negocioId, set: valores });
    });
  } catch (error) {
    throw traducir(error);
  }
}

export interface WaCuentaVisible {
  phoneNumberId: string;
  wabaId: string;
  displayPhone: string;
  conectadoAt: Date;
}

/** La cuenta SIN el token (ni cifrado). Staff y otros negocios: `null` (RLS). */
export async function leerWaCuenta(db: Db, ctx: TenantContext): Promise<WaCuentaVisible | null> {
  return withTenant(db, ctx, async (tx) => {
    const [f] = await tx
      .select({
        phoneNumberId: schema.waCuenta.phoneNumberId,
        wabaId: schema.waCuenta.wabaId,
        displayPhone: schema.waCuenta.displayPhone,
        conectadoAt: schema.waCuenta.conectadoAt,
      })
      .from(schema.waCuenta)
      .where(eq(schema.waCuenta.negocioId, ctx.negocioId));
    return f ?? null;
  });
}

/** Borra la fila (el token deja de existir en Turnia). `false` si no había nada que borrar o no es owner. */
export async function desconectarWaCuenta(db: Db, ctx: TenantContext): Promise<boolean> {
  return withTenant(db, ctx, async (tx) => {
    const borradas = await tx
      .delete(schema.waCuenta)
      .where(eq(schema.waCuenta.negocioId, ctx.negocioId))
      .returning({ id: schema.waCuenta.negocioId });
    return borradas.length > 0;
  });
}

export interface EstadoConexionWa {
  conectado: boolean;
  conectadoAt: Date | null;
  displayPhone: string | null;
}

/**
 * "¿Está conectado WhatsApp?" para CUALQUIER miembro del negocio activo, staff incluido: llama a `wa_conexion_estado()`
 * (SECURITY DEFINER), que devuelve solo `{ conectado, conectado_at, display_phone }`: nunca el token ni los ids.
 */
export async function estadoConexionWa(db: Db, ctx: TenantContext): Promise<EstadoConexionWa> {
  return withTenant(db, ctx, async (tx) => {
    const r = await tx.execute<{
      conectado: boolean;
      conectado_at: Date | string | null;
      display_phone: string | null;
    }>(sql`select conectado, conectado_at, display_phone from public.wa_conexion_estado()`);
    const f = r.rows[0];
    return {
      conectado: f?.conectado === true,
      conectadoAt: aFecha(f?.conectado_at),
      displayPhone: f?.display_phone ?? null,
    };
  });
}

/** Worker: el negocio dueño de un número de WhatsApp (para rutear un webhook); `null` si no está conectado. */
export async function negocioPorPhoneNumberId(
  db: Db,
  phoneNumberId: string,
): Promise<string | null> {
  if (typeof phoneNumberId !== "string" || !ID_REGEX.test(phoneNumberId)) {
    throw new WaCuentaError("datos_invalidos", "phoneNumberId debe ser numérico");
  }
  const [f] = await db
    .select({ negocioId: schema.waCuenta.negocioId })
    .from(schema.waCuenta)
    .where(eq(schema.waCuenta.phoneNumberId, phoneNumberId));
  return f?.negocioId ?? null;
}

export interface WaCuentaParaEnvio {
  negocioId: string;
  phoneNumberId: string;
  wabaId: string;
  /** Texto cifrado: quien envía lo descifra con la clave de tokens (la base nunca la tiene). */
  accessTokenCifrado: string;
}

/** Worker: lo mínimo para enviar un mensaje por la Cloud API en nombre del negocio; `null` si no conectó WhatsApp. */
export async function leerWaCuentaParaEnvio(
  db: Db,
  negocioId: string,
): Promise<WaCuentaParaEnvio | null> {
  assertUuid(negocioId, "negocioId");
  const [f] = await db
    .select({
      negocioId: schema.waCuenta.negocioId,
      phoneNumberId: schema.waCuenta.phoneNumberId,
      wabaId: schema.waCuenta.wabaId,
      accessTokenCifrado: schema.waCuenta.accessTokenCifrado,
    })
    .from(schema.waCuenta)
    .where(eq(schema.waCuenta.negocioId, negocioId));
  return f ?? null;
}
