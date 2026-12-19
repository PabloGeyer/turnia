import { asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";
import { assertUuid, withUsuario } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

export const NEGOCIO_NOMBRE_MAX = 80;
export const NEGOCIO_RUBRO_MAX = 60;

// Control characters (including NUL, which Postgres rejects in text anyway)
// never belong in a display name.
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type CampoNegocio = "nombre" | "rubro";

export class NegocioInvalidoError extends Error {
  constructor(
    readonly campo: CampoNegocio,
    message: string,
  ) {
    super(message);
    this.name = "NegocioInvalidoError";
  }
}

export interface NuevoNegocio {
  nombre: string;
  rubro: string;
}

export interface NegocioDelUsuario {
  id: string;
  nombre: string;
  rubro: string;
  rol: "owner" | "staff";
}

function validarCampo(campo: CampoNegocio, valor: unknown, max: number): string {
  const limpio = typeof valor === "string" ? valor.trim() : "";
  if (limpio.length === 0) {
    throw new NegocioInvalidoError(campo, `${campo} is required`);
  }
  if (limpio.length > max) {
    throw new NegocioInvalidoError(campo, `${campo} must be at most ${max} characters`);
  }
  if (hasControlChars(limpio)) {
    throw new NegocioInvalidoError(campo, `${campo} must not contain control characters`);
  }
  return limpio;
}

/** Trims and validates the user-supplied fields of a new negocio. */
export function validarNuevoNegocio(input: NuevoNegocio): NuevoNegocio {
  return {
    nombre: validarCampo("nombre", input.nombre, NEGOCIO_NOMBRE_MAX),
    rubro: validarCampo("rubro", input.rubro, NEGOCIO_RUBRO_MAX),
  };
}

/**
 * Creates a negocio owned by `usuarioId` through `crear_negocio()`, the only
 * path `turnia_app` has to insert one (negocio + owner membership, atomic).
 */
export async function crearNegocio(
  db: Db,
  usuarioId: string,
  input: NuevoNegocio,
): Promise<string> {
  const validUsuarioId = assertUuid(usuarioId, "usuarioId");
  const { nombre, rubro } = validarNuevoNegocio(input);
  return withUsuario(db, validUsuarioId, async (tx) => {
    const result = await tx.execute<{ id: string }>(
      sql`select crear_negocio(${nombre}, ${rubro}) as id`,
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("crear_negocio returned no id");
    return id;
  });
}

/** Negocios `usuarioId` belongs to, with their role, oldest first. RLS-scoped. */
export async function listarNegocios(db: Db, usuarioId: string): Promise<NegocioDelUsuario[]> {
  const validUsuarioId = assertUuid(usuarioId, "usuarioId");
  return withUsuario(db, validUsuarioId, (tx) =>
    tx
      .select({
        id: schema.negocio.id,
        nombre: schema.negocio.nombre,
        rubro: schema.negocio.rubro,
        rol: schema.membresia.rol,
      })
      .from(schema.membresia)
      .innerJoin(schema.negocio, eq(schema.negocio.id, schema.membresia.negocioId))
      .where(eq(schema.membresia.usuarioId, validUsuarioId))
      .orderBy(asc(schema.negocio.createdAt), asc(schema.negocio.id)),
  );
}
