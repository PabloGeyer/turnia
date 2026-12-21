import { desc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { TenantContext } from "./reservas.js";
import * as schema from "./schema.js";
import { withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Cuenta de Mercado Pago del negocio (`mp_cuenta`) y lo que el panel de pagos lee, como funciones
 * del repositorio: la web no toca tablas ni `schema`. Corren como `turnia_app` bajo `withTenant`.
 * Los tokens llegan ya cifrados (AES-256-GCM, `PAGOS_TOKENS_KEY`): la base nunca los ve en claro.
 */

export interface CuentaNueva {
  mpUserId: string;
  accessTokenCifrado: string;
  refreshTokenCifrado: string;
  expiraAt: Date;
  scope: string;
}

/** Alta o reemplazo de la cuenta del negocio (1:1). RLS: solo owners; el staff recibe 42501. */
export async function conectarCuenta(
  db: Db,
  ctx: TenantContext,
  cuenta: CuentaNueva,
): Promise<void> {
  await withTenant(db, ctx, async (tx) => {
    const valores = { ...cuenta, conectadoAt: new Date() };
    await tx
      .insert(schema.mpCuenta)
      .values({ negocioId: ctx.negocioId, ...valores })
      .onConflictDoUpdate({ target: schema.mpCuenta.negocioId, set: valores });
  });
}

export interface CuentaVisible {
  mpUserId: string;
  conectadoAt: Date;
  expiraAt: Date;
}

/** Estado de la conexión SIN los tokens (ni siquiera cifrados se seleccionan). Staff: `null` (RLS). */
export async function leerCuenta(db: Db, ctx: TenantContext): Promise<CuentaVisible | null> {
  return withTenant(db, ctx, async (tx) => {
    const [f] = await tx
      .select({
        mpUserId: schema.mpCuenta.mpUserId,
        conectadoAt: schema.mpCuenta.conectadoAt,
        expiraAt: schema.mpCuenta.expiraAt,
      })
      .from(schema.mpCuenta)
      .where(eq(schema.mpCuenta.negocioId, ctx.negocioId));
    return f ?? null;
  });
}

/** Borra la fila (los tokens dejan de existir en Turnia). `false` si no había nada que borrar. */
export async function desconectarCuenta(db: Db, ctx: TenantContext): Promise<boolean> {
  return withTenant(db, ctx, async (tx) => {
    const borradas = await tx
      .delete(schema.mpCuenta)
      .where(eq(schema.mpCuenta.negocioId, ctx.negocioId))
      .returning({ id: schema.mpCuenta.negocioId });
    return borradas.length > 0;
  });
}

export interface EstadoConexionMp {
  conectado: boolean;
  /** Cuándo se conectó; `null` si no hay cuenta (o quien consulta no es miembro del negocio activo). */
  conectadoAt: Date | null;
}

/**
 * "¿Está conectado Mercado Pago?" para CUALQUIER miembro del negocio activo, staff incluido:
 * llama a `mp_conexion_estado()` (SECURITY DEFINER), que devuelve solo `{ conectado, conectado_at }`
 * — nunca tokens, ni cifrados, ni el id de la cuenta. Quien no es miembro, o sin contexto, ve "no conectado".
 */
export async function estadoConexionMp(db: Db, ctx: TenantContext): Promise<EstadoConexionMp> {
  return withTenant(db, ctx, async (tx) => {
    const r = await tx.execute<{ conectado: boolean; conectado_at: Date | string | null }>(
      sql`select conectado, conectado_at from public.mp_conexion_estado()`,
    );
    const f = r.rows[0];
    // `execute` returns the raw driver values: timestamptz may arrive as text.
    const conectadoAt = f?.conectado_at == null ? null : new Date(f.conectado_at);
    return { conectado: f?.conectado === true, conectadoAt };
  });
}

export interface PagoDelPanel {
  id: string;
  estado: string;
  monto: number;
  creadoAt: Date;
  turnoInicio: Date;
  /** URL de pago de Mercado Pago, o null mientras no exista. */
  linkPago: string | null;
  /** Código corto si no se pudo crear el link (p. ej. `mp_no_conectado`). */
  linkError: string | null;
}

/** Últimos 20 pagos del negocio activo (los miembros, incluido el staff, pueden leerlos). */
export async function listarUltimosPagos(db: Db, ctx: TenantContext): Promise<PagoDelPanel[]> {
  return withTenant(db, ctx, (tx) =>
    tx
      .select({
        id: schema.pago.id,
        estado: schema.pago.estado,
        monto: schema.pago.monto,
        creadoAt: schema.pago.creadoAt,
        turnoInicio: schema.turno.inicio,
        linkPago: schema.pago.linkPago,
        linkError: schema.pago.linkError,
      })
      .from(schema.pago)
      .innerJoin(schema.turno, eq(schema.turno.id, schema.pago.turnoId))
      .where(eq(schema.pago.negocioId, ctx.negocioId))
      .orderBy(desc(schema.pago.creadoAt), desc(schema.pago.id))
      .limit(20),
  );
}
