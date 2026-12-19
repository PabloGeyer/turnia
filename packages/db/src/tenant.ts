import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "./schema.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(value: string, label: string): string {
  if (typeof value !== "string" || !UUID_REGEX.test(value)) {
    throw new Error(`${label} must be a valid UUID`);
  }
  return value;
}

type Db = NodePgDatabase<typeof schema>;

/**
 * Runs `fn` in a transaction with `app.usuario_id` and `app.negocio_id`
 * set as transaction-local settings, so the RLS policies scope every
 * query to that tenant. The settings never leak outside the transaction.
 */
export async function withTenant<T>(
  db: Db,
  context: { usuarioId: string; negocioId: string },
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  const usuarioId = assertUuid(context.usuarioId, "usuarioId");
  const negocioId = assertUuid(context.negocioId, "negocioId");
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.usuario_id', ${usuarioId}, true)`);
    await tx.execute(sql`select set_config('app.negocio_id', ${negocioId}, true)`);
    return fn(tx);
  });
}

/**
 * Runs `fn` in a transaction with only `app.usuario_id` set, for
 * user-level queries without an active negocio (e.g. listing businesses
 * the user belongs to before picking one).
 */
export async function withUsuario<T>(
  db: Db,
  usuarioId: string,
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  const validUsuarioId = assertUuid(usuarioId, "usuarioId");
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.usuario_id', ${validUsuarioId}, true)`);
    return fn(tx);
  });
}
