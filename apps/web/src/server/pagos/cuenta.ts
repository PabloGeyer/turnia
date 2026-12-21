import { schema, type TenantContext, withTenant } from "@turnia/db";
import { desc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

type Db = NodePgDatabase<typeof schema>;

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

export interface PagoDelPanel {
  id: string;
  estado: string;
  monto: number;
  creadoAt: Date;
  turnoInicio: Date;
  linkPago: string | null;
  linkError: string | null;
}

/** Últimos 20 pagos del negocio activo (los miembros, incluido el staff, pueden leerlos). */
export async function listarPagos(db: Db, ctx: TenantContext): Promise<PagoDelPanel[]> {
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
