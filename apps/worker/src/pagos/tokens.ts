import { cifrarToken, descifrarToken } from "@turnia/core";
import { schema } from "@turnia/db";
import type { ProveedorPagos } from "@turnia/pagos";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { FalloPermanente } from "./errores.js";
import type { LogPagos } from "./webhook.js";

export type WorkerDb = NodePgDatabase<typeof schema>;

export interface DepsPagos {
  /** Connected with a login granted `turnia_worker`. */
  db: WorkerDb;
  proveedor: ProveedorPagos;
  /** AES-256 key of the stored tokens (`PAGOS_TOKENS_KEY`). */
  clave: Uint8Array;
  ahora: () => Date;
  log: LogPagos;
}

/** Refresh the access token when it expires within this margin. */
const MARGEN_EXPIRACION_MS = 5 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Convention for the `external_reference` of the payment link (`crearLinkDePago`): the web app must
 * create it with this function. It lets the worker find the turno of a payment without trusting the
 * webhook body (the reference comes from the payment queried to MP).
 */
export function referenciaExterna(negocioId: string, turnoId: string): string {
  return `${negocioId}:${turnoId}`;
}

export function parsearReferencia(
  referencia: string | null | undefined,
): { negocioId: string; turnoId: string } | null {
  const partes = referencia?.split(":") ?? [];
  const [negocioId, turnoId] = partes;
  if (partes.length !== 2 || !negocioId || !turnoId) return null;
  if (!UUID.test(negocioId) || !UUID.test(turnoId)) return null;
  return { negocioId: negocioId.toLowerCase(), turnoId: turnoId.toLowerCase() };
}

/** The negocio that connected this Mercado Pago account, or null. */
export async function negocioDeMpUser(db: WorkerDb, mpUserId: string): Promise<string | null> {
  const [fila] = await db
    .select({ negocioId: schema.mpCuenta.negocioId })
    .from(schema.mpCuenta)
    .where(eq(schema.mpCuenta.mpUserId, mpUserId));
  return fila?.negocioId ?? null;
}

/**
 * Decrypted access token of a negocio. If it expires within 5 minutes it is refreshed through the
 * provider and the new ciphertexts are stored — all under a row lock, so two jobs never refresh
 * (and burn the single-use refresh token) at the same time: the second one finds it already fresh.
 */
export async function obtenerAccessToken(deps: DepsPagos, negocioId: string): Promise<string> {
  const { db, proveedor, clave } = deps;
  return db.transaction(async (tx) => {
    const [cuenta] = await tx
      .select({
        access: schema.mpCuenta.accessTokenCifrado,
        refresh: schema.mpCuenta.refreshTokenCifrado,
        expiraAt: schema.mpCuenta.expiraAt,
      })
      .from(schema.mpCuenta)
      .where(eq(schema.mpCuenta.negocioId, negocioId))
      .for("update");
    if (!cuenta) throw new FalloPermanente("cuenta_desconocida");
    const ahora = deps.ahora();
    try {
      if (cuenta.expiraAt.getTime() - ahora.getTime() > MARGEN_EXPIRACION_MS) {
        return descifrarToken(cuenta.access, clave);
      }
      const refreshToken = descifrarToken(cuenta.refresh, clave);
      const nuevos = await proveedor.refrescarToken({ refreshToken });
      await tx
        .update(schema.mpCuenta)
        .set({
          accessTokenCifrado: cifrarToken(nuevos.accessToken, clave),
          refreshTokenCifrado: cifrarToken(nuevos.refreshToken, clave),
          expiraAt: new Date(ahora.getTime() + nuevos.expiraEn * 1000),
        })
        .where(eq(schema.mpCuenta.negocioId, negocioId));
      deps.log("pago.token_renovado", { negocioId });
      return nuevos.accessToken;
    } catch (error) {
      // Decryption failures (wrong key, tampered data) never reveal anything; ErrorPagos pass through.
      if (error instanceof Error && error.name === "CifradoError") {
        throw new FalloPermanente("tokens_ilegibles");
      }
      throw error;
    }
  });
}
