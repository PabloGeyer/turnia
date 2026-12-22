import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { sqlstateDe } from "./reservas.js";
import type * as schema from "./schema.js";
import { assertUuid } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 5: identidad del bot. El motor (`reservarConSena`, `cancelarTurno`, `reprogramarTurno`,
 * `consultarDisponibilidad`) corre como `turnia_app` bajo `withTenant` con un `usuarioId` miembro del negocio.
 * El bot usa el usuario de servicio "Bot" del negocio: membresía `staff`, sin cuenta (no puede iniciar sesión),
 * así que hereda todos los guards del staff (no aplica configuración, no borra clientes, no ve otro negocio).
 * Ver README ("Identidad del bot").
 */

export type BotUsuarioCodigo = "negocio_no_encontrado" | "usuario_bot_invalido" | "error_base";

export class BotUsuarioError extends Error {
  constructor(
    readonly codigo: BotUsuarioCodigo,
    message: string,
  ) {
    super(message);
    this.name = "BotUsuarioError";
  }
}

/** Email reservado del usuario Bot del negocio (dominio `.invalid`: nunca recibe correo). */
export function emailDelBot(negocioId: string): string {
  return `bot+${assertUuid(negocioId, "negocioId").toLowerCase()}@turnia.invalid`;
}

/** Dominio reservado a usuarios de servicio (nunca recibe correo). */
export const DOMINIO_EMAIL_RESERVADO = "turnia.invalid";

/**
 * ¿Es una dirección reservada a cuentas de servicio (el Bot de un negocio, `bot+<negocio>@turnia.invalid`)?
 * Más amplia que `emailDelBot` a propósito: todo el dominio `turnia.invalid` (y subdominios), sin importar
 * mayúsculas, espacios ni formas Unicode compatibles. Better Auth la usa para no iniciar sesión, no registrar,
 * no vincular cuentas ni mandar correo a esas direcciones.
 */
export function esEmailReservado(email: unknown): boolean {
  if (typeof email !== "string") return false;
  const e = email.normalize("NFKC").trim().toLowerCase();
  const arroba = e.lastIndexOf("@");
  if (arroba === -1) return false;
  const dominio = e.slice(arroba + 1);
  return dominio === DOMINIO_EMAIL_RESERVADO || dominio.endsWith(`.${DOMINIO_EMAIL_RESERVADO}`);
}

/**
 * Worker (login de `turnia_worker`, sin tenant): devuelve el `usuarioId` del Bot del negocio, creándolo (usuario +
 * membresía `staff`) si hace falta. Idempotente, también bajo concurrencia. Es la ÚNICA vía: el worker no tiene
 * permisos sobre `usuario` ni `membresia`, y la función de la base no recibe email ni rol.
 */
export async function asegurarUsuarioBot(db: Db, negocioId: string): Promise<string> {
  assertUuid(negocioId, "negocioId");
  try {
    const r = await db.execute<{ id: string }>(
      sql`select public.asegurar_usuario_bot(${negocioId}::uuid) as id`,
    );
    const id = r.rows[0]?.id;
    if (!id) throw new Error("asegurar_usuario_bot no devolvió el usuario");
    return id;
  } catch (error) {
    const code = sqlstateDe(error);
    const cause = (error as { cause?: { constraint?: string } } | undefined)?.cause;
    const constraint = (error as { constraint?: string }).constraint ?? cause?.constraint;
    if (code === "P0002") {
      throw new BotUsuarioError("negocio_no_encontrado", "No encontramos ese negocio.");
    }
    if (constraint === "usuario_bot_invalido") {
      throw new BotUsuarioError(
        "usuario_bot_invalido",
        "El usuario del bot de este negocio no es válido.",
      );
    }
    if (
      code !== undefined ||
      (error instanceof Error && error.message.startsWith("Failed query"))
    ) {
      throw new BotUsuarioError(
        "error_base",
        "No pudimos preparar el bot del negocio. Probá de nuevo.",
      );
    }
    throw error;
  }
}
