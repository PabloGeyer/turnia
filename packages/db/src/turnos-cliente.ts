import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { TenantContext } from "./reservas.js";
import type * as schema from "./schema.js";
import { withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

export interface TurnoDelClienteParaPanel {
  id: string;
  inicio: Date;
  fin: Date;
  estado: string;
  servicio: string;
  profesional: string;
  precio: number;
  senaMonto: number;
}

type FilaTurno = {
  id: string;
  inicio: Date | string;
  fin: Date | string;
  estado: string;
  servicio: string;
  profesional: string;
  precio: number;
  sena_monto: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Panel (`turnia_app` bajo `withTenant`): TODOS los turnos de un cliente del negocio activo, de cualquier estado, del más
 * nuevo al más viejo (hasta 100). Id inválido o de otro negocio → `[]`. No confundir con `listarTurnosDeCliente` del bot
 * (`bot-motor.ts`): esa solo trae los futuros y activos.
 */
export async function listarTurnosDelClienteParaPanel(
  db: Db,
  ctx: TenantContext,
  clienteId: string,
): Promise<TurnoDelClienteParaPanel[]> {
  if (typeof clienteId !== "string" || !UUID.test(clienteId)) return [];
  return withTenant(db, ctx, async (tx) => {
    const r = await tx.execute<FilaTurno>(sql`
      select t.id, t.inicio, t.fin, t.estado, s.nombre as servicio, p.nombre as profesional,
             t.precio, t.sena_monto
      from turno t
      join servicio s on s.id = t.servicio_id and s.negocio_id = t.negocio_id
      join profesional p on p.id = t.profesional_id and p.negocio_id = t.negocio_id
      where t.cliente_id = ${clienteId} and t.negocio_id = ${ctx.negocioId}
      order by t.inicio desc, t.id
      limit 100`);
    return r.rows.map((f) => ({
      id: f.id,
      inicio: new Date(f.inicio),
      fin: new Date(f.fin),
      estado: f.estado,
      servicio: f.servicio,
      profesional: f.profesional,
      precio: f.precio,
      senaMonto: f.sena_monto,
    }));
  });
}
