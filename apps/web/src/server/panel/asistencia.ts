import { marcarAsistencia, ReservaError, schema, withTenant } from "@turnia/db";
import { and, desc, eq, gt, lte } from "drizzle-orm";
import { type Ctx, type Db, esUuid } from "../conversaciones/bandeja";

/**
 * "¿Vino?" del panel (S9): los turnos pasados que el negocio todavía no marcó y las dos marcas
 * (vino → `completado`, no vino → `ausente`). El negocio sale de la SESIÓN; la base (RLS) decide
 * qué turnos son del negocio y `marcarAsistencia` de `@turnia/db` aplica las reglas (no marca
 * futuros, cancelados ni pendientes de seña). A las 48 h del fin sin marcar, el worker los da por
 * completados.
 */

export const DIAS_PENDIENTES = 7;
const LIMITE_PENDIENTES = 50;
const DIA_MS = 86_400_000;

export interface TurnoPendiente {
  id: string;
  inicio: Date;
  fin: Date;
  clienteNombre: string;
  servicioNombre: string;
  profesionalNombre: string;
}

/** Turnos `reservado` que ya empezaron en los últimos 7 días, del más nuevo al más viejo (hasta 50). */
export function listarPendientesAsistencia(
  db: Db,
  ctx: Ctx,
  ahora: Date,
): Promise<TurnoPendiente[]> {
  const desde = new Date(ahora.getTime() - DIAS_PENDIENTES * DIA_MS);
  return withTenant(db, ctx, (tx) =>
    tx
      .select({
        id: schema.turno.id,
        inicio: schema.turno.inicio,
        fin: schema.turno.fin,
        clienteNombre: schema.turno.clienteNombre,
        servicioNombre: schema.servicio.nombre,
        profesionalNombre: schema.profesional.nombre,
      })
      .from(schema.turno)
      .innerJoin(schema.servicio, eq(schema.servicio.id, schema.turno.servicioId))
      .innerJoin(schema.profesional, eq(schema.profesional.id, schema.turno.profesionalId))
      .where(
        and(
          eq(schema.turno.negocioId, ctx.negocioId),
          eq(schema.turno.estado, "reservado"),
          lte(schema.turno.inicio, ahora),
          gt(schema.turno.inicio, desde),
        ),
      )
      .orderBy(desc(schema.turno.inicio), desc(schema.turno.id))
      .limit(LIMITE_PENDIENTES),
  );
}

export type CodigoAsistencia =
  | "id_invalido"
  | "estado_invalido"
  | "turno_no_encontrado"
  | "turno_futuro"
  | "turno_no_marcable"
  | "error";

export type ResultadoAsistencia =
  | { ok: true; cambio: boolean }
  | { ok: false; codigo: CodigoAsistencia };

export async function marcarAsistenciaPanel(
  db: Db,
  ctx: Ctx,
  input: { turnoId: string; estado: "completado" | "ausente"; ahora: Date },
): Promise<ResultadoAsistencia> {
  if (!esUuid(input.turnoId)) return { ok: false, codigo: "id_invalido" };
  if (input.estado !== "completado" && input.estado !== "ausente") {
    return { ok: false, codigo: "estado_invalido" };
  }
  try {
    const r = await marcarAsistencia(db, ctx, input);
    return { ok: true, cambio: r.cambio };
  } catch (error) {
    if (error instanceof ReservaError) {
      if (
        error.codigo === "turno_no_encontrado" ||
        error.codigo === "turno_futuro" ||
        error.codigo === "turno_no_marcable"
      ) {
        return { ok: false, codigo: error.codigo };
      }
    }
    // Cualquier otra cosa (red, bug): solo el tipo, nunca el mensaje (puede traer datos del cliente).
    console.error(
      "asistencia: error inesperado",
      error instanceof Error ? error.name : "desconocido",
    );
    return { ok: false, codigo: "error" };
  }
}

type Aviso = { tipo: "ok" | "error"; texto: string };
const GENERICO: Aviso = { tipo: "error", texto: "No pudimos guardar la marca. Probá de nuevo." };
const MENSAJES: Record<string, Aviso> = {
  marcado_vino: { tipo: "ok", texto: "Listo: marcaste que vino." },
  marcado_no_vino: { tipo: "ok", texto: "Listo: marcaste que no vino." },
  id_invalido: { tipo: "error", texto: "No encontramos ese turno. Recargá la página." },
  estado_invalido: { tipo: "error", texto: "No entendimos la marca. Recargá la página." },
  turno_no_encontrado: { tipo: "error", texto: "No encontramos ese turno. Recargá la página." },
  turno_futuro: { tipo: "error", texto: "Ese turno todavía no empezó, no se puede marcar." },
  turno_no_marcable: {
    tipo: "error",
    texto: "Ese turno ya no se puede marcar (está cancelado, sin seña o ya marcado de otra forma).",
  },
  error: GENERICO,
};

/** Mensaje en español de un código de la URL; lo desconocido cae a uno genérico. */
export function mensajeAsistencia(codigo: string | undefined): {
  tipo: "ok" | "error";
  texto: string;
} {
  return codigo !== undefined && Object.hasOwn(MENSAJES, codigo)
    ? (MENSAJES[codigo] as { tipo: "ok" | "error"; texto: string })
    : GENERICO;
}
