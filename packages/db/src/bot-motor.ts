import { and, asc, eq, gt, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { TenantContext } from "./reservas.js";
import * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 5 · T5: lecturas que el EjecutorTools del bot necesita del motor. Corren como `turnia_app` bajo `withTenant`
 * con el usuario Bot (staff): RLS limita todo al negocio activo. El worker las usa para resolver nombres → ids y para
 * saber cuáles turnos son de qué cliente (el motor deja al Bot operar sobre CUALQUIER turno del negocio: la barrera
 * de "solo los del cliente de la conversación" se hace con estas lecturas).
 */

export interface CatalogoBot {
  servicios: { id: string; clave: string; nombre: string; activo: boolean }[];
  profesionales: { id: string; clave: string; nombre: string; activo: boolean }[];
}

/** Ids, claves y nombres de servicios y profesionales del negocio activo (la config del bot trabaja con claves). */
export async function leerCatalogoBot(db: Db, ctx: TenantContext): Promise<CatalogoBot> {
  return withTenant(db, ctx, async (tx) => {
    const servicios = await tx
      .select({
        id: schema.servicio.id,
        clave: schema.servicio.clave,
        nombre: schema.servicio.nombre,
        activo: schema.servicio.activo,
      })
      .from(schema.servicio)
      .where(eq(schema.servicio.negocioId, ctx.negocioId))
      .orderBy(asc(schema.servicio.clave));
    const profesionales = await tx
      .select({
        id: schema.profesional.id,
        clave: schema.profesional.clave,
        nombre: schema.profesional.nombre,
        activo: schema.profesional.activo,
      })
      .from(schema.profesional)
      .where(eq(schema.profesional.negocioId, ctx.negocioId))
      .orderBy(asc(schema.profesional.clave));
    return { servicios, profesionales };
  });
}

export interface TurnoDeCliente {
  id: string;
  clienteId: string | null;
  inicio: Date;
  estado: "pendiente_sena" | "reservado" | "cancelado" | "completado" | "ausente";
  servicioNombre: string;
  profesionalNombre: string;
  precio: number;
  senaMonto: number;
}

const columnasTurno = {
  id: schema.turno.id,
  clienteId: schema.turno.clienteId,
  inicio: schema.turno.inicio,
  estado: schema.turno.estado,
  servicioNombre: schema.servicio.nombre,
  profesionalNombre: schema.profesional.nombre,
  precio: schema.turno.precio,
  senaMonto: schema.turno.senaMonto,
};

/**
 * Turnos futuros y activos (`pendiente_sena` o `reservado`) de UN cliente del negocio activo, del más próximo al más
 * lejano. Es la lista de la que sale todo lo que el bot puede reprogramar o cancelar.
 */
export async function listarTurnosDeCliente(
  db: Db,
  ctx: TenantContext,
  input: { clienteId: string; ahora: Date; limite?: number },
): Promise<TurnoDeCliente[]> {
  assertUuid(input.clienteId, "clienteId");
  const limite = Math.min(Math.max(Math.trunc(input.limite ?? 10), 1), 50);
  return withTenant(db, ctx, (tx) =>
    tx
      .select(columnasTurno)
      .from(schema.turno)
      .innerJoin(
        schema.servicio,
        and(
          eq(schema.servicio.id, schema.turno.servicioId),
          eq(schema.servicio.negocioId, schema.turno.negocioId),
        ),
      )
      .innerJoin(
        schema.profesional,
        and(
          eq(schema.profesional.id, schema.turno.profesionalId),
          eq(schema.profesional.negocioId, schema.turno.negocioId),
        ),
      )
      .where(
        and(
          eq(schema.turno.negocioId, ctx.negocioId),
          eq(schema.turno.clienteId, input.clienteId),
          inArray(schema.turno.estado, ["pendiente_sena", "reservado"]),
          gt(schema.turno.inicio, input.ahora),
        ),
      )
      .orderBy(asc(schema.turno.inicio), asc(schema.turno.id))
      .limit(limite),
  );
}

/** Un turno del negocio activo con sus nombres (cualquier estado); `null` si no existe en ese negocio. */
export async function leerTurnoDelNegocio(
  db: Db,
  ctx: TenantContext,
  turnoId: string,
): Promise<TurnoDeCliente | null> {
  assertUuid(turnoId, "turnoId");
  return withTenant(db, ctx, async (tx) => {
    const [f] = await tx
      .select(columnasTurno)
      .from(schema.turno)
      .innerJoin(
        schema.servicio,
        and(
          eq(schema.servicio.id, schema.turno.servicioId),
          eq(schema.servicio.negocioId, schema.turno.negocioId),
        ),
      )
      .innerJoin(
        schema.profesional,
        and(
          eq(schema.profesional.id, schema.turno.profesionalId),
          eq(schema.profesional.negocioId, schema.turno.negocioId),
        ),
      )
      .where(and(eq(schema.turno.id, turnoId), eq(schema.turno.negocioId, ctx.negocioId)));
    return f ?? null;
  });
}
