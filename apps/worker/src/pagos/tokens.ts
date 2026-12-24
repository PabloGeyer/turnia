import { cifrarToken, descifrarToken } from "@turnia/core";
import { schema } from "@turnia/db";
import { ErrorPagos, type ProveedorPagos } from "@turnia/pagos";
import { asc, eq } from "drizzle-orm";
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
  /**
   * Avisos por WhatsApp (Fase 5 · T5), si el módulo está activo: el link de la seña ya existe / la seña se acreditó. Un
   * fallo acá NUNCA hace fallar el job de pagos (se loguea): el aviso es una consecuencia, no parte del cobro.
   */
  avisos?: AvisosDePagos;
}

export interface AvisosDePagos {
  linkCreado(p: { negocioId: string; pagoId: string }): Promise<void>;
  pagoConfirmado(p: { negocioId: string; turnoId: string }): Promise<void>;
  /**
   * Fase 6 (S7, «algo anda mal»): un problema de Mercado Pago que el dueño debería saber. `referencia` identifica el incidente
   * (el id del pago de un reembolso agotado); sin ella, un aviso por día. Opcional y a prueba de fallos: quien llama ignora el rechazo.
   */
  algoAndaMal?(p: {
    negocioId: string;
    motivo: "mp_desconectado" | "mp_token" | "reembolso_agotado";
    referencia?: string | undefined;
  }): Promise<void>;
}

/** Mejor esfuerzo: un aviso al dueño nunca cambia el resultado de un cobro, un reembolso ni un link. */
export function avisarProblemaMp(
  deps: Pick<DepsPagos, "avisos" | "log">,
  p: {
    negocioId: string;
    motivo: "mp_desconectado" | "mp_token" | "reembolso_agotado";
    referencia?: string;
  },
): void {
  try {
    void deps.avisos
      ?.algoAndaMal?.(p)
      .catch(() => deps.log("pago.aviso_problema_no_encolado", { motivo: p.motivo }));
  } catch {
    deps.log("pago.aviso_problema_no_encolado", { motivo: p.motivo });
  }
}

/** Refresh the access token when it expires within this margin. */
const MARGEN_EXPIRACION_MS = 5 * 60_000;

/**
 * Every negocio that connected this Mercado Pago account (the same seller can be connected to more
 * than one negocio), in a stable order. Empty when none did.
 */
export async function negociosDeMpUser(db: WorkerDb, mpUserId: string): Promise<string[]> {
  const filas = await db
    .select({ negocioId: schema.mpCuenta.negocioId })
    .from(schema.mpCuenta)
    .where(eq(schema.mpCuenta.mpUserId, mpUserId))
    .orderBy(asc(schema.mpCuenta.negocioId));
  return filas.map((f) => f.negocioId);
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
    if (!cuenta) {
      avisarProblemaMp(deps, { negocioId, motivo: "mp_desconectado" });
      throw new FalloPermanente("cuenta_desconocida");
    }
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
      // The refresh was refused (revoked or expired grant): the seller has to connect again.
      if (
        error instanceof ErrorPagos &&
        (error.codigo === "token_invalido" || error.codigo === "rechazado")
      ) {
        avisarProblemaMp(deps, { negocioId, motivo: "mp_token" });
      }
      throw error;
    }
  });
}
