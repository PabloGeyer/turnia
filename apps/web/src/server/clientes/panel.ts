import {
  borrarCliente,
  type Cliente,
  type ClienteBorrado,
  type ClienteCodigo,
  ClienteError,
  leerCliente,
  listarClientes,
  withTenant,
} from "@turnia/db";
import { sql } from "drizzle-orm";
import { type Ctx, type Db, esUuid } from "../conversaciones/bandeja";

/**
 * Clientes del panel (S9). Lecturas y borrado sobre el repositorio de `@turnia/db` (RLS: solo el
 * negocio activo; el borrado lo exige dueño en la base). Único agregado local: los turnos de un
 * cliente (`listarTurnosDeCliente`), una lectura de solo SELECT bajo `withTenant` — el repositorio
 * todavía no la expone (ver README).
 */
export const CONFIRMACION_BORRADO = "BORRAR";

export function listarClientesPanel(
  db: Db,
  ctx: Ctx,
  busqueda: string | undefined,
): Promise<Cliente[]> {
  return listarClientes(db, ctx, { limite: 200, ...(busqueda ? { busqueda } : {}) });
}

/** El cliente del negocio activo (con los datos en `null` si ya se borró); otro negocio → `null`. */
export async function leerClientePanel(
  db: Db,
  ctx: Ctx,
  clienteId: string,
): Promise<Cliente | null> {
  if (!esUuid(clienteId)) return null;
  return leerCliente(db, ctx, clienteId);
}

export interface TurnoDeCliente {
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

/** Los turnos del cliente (hasta 100, del más nuevo al más viejo). Id inválido o ajeno → `[]`. */
export async function listarTurnosDeCliente(
  db: Db,
  ctx: Ctx,
  clienteId: string,
): Promise<TurnoDeCliente[]> {
  if (!esUuid(clienteId)) return [];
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

/** Turnos que siguen activos (pendiente de seña o reservado) y todavía no empezaron. */
export function contarTurnosFuturosActivos(
  turnos: ReadonlyArray<Pick<TurnoDeCliente, "estado" | "inicio">>,
  ahora: Date,
): number {
  return turnos.filter(
    (t) =>
      (t.estado === "pendiente_sena" || t.estado === "reservado") &&
      t.inicio.getTime() > ahora.getTime(),
  ).length;
}

export type CodigoBorrado = ClienteCodigo | "sin_confirmacion" | "id_invalido";

export type ResultadoBorrado =
  | { ok: true; resultado: ClienteBorrado }
  | { ok: false; codigo: CodigoBorrado };

/**
 * Borra a un cliente a pedido. Exige la confirmación escrita (`BORRAR`) además de ser dueño: la
 * base rechaza al staff (`solo_owner`) y a quien no es del negocio (`cliente_no_encontrado`).
 */
export async function borrarClientePanel(
  db: Db,
  ctx: Ctx,
  input: { clienteId: string; confirmacion: string; ahora: Date },
): Promise<ResultadoBorrado> {
  if (!esUuid(input.clienteId)) return { ok: false, codigo: "id_invalido" };
  if (
    typeof input.confirmacion !== "string" ||
    input.confirmacion.trim() !== CONFIRMACION_BORRADO
  ) {
    return { ok: false, codigo: "sin_confirmacion" };
  }
  try {
    const resultado = await borrarCliente(db, ctx, {
      clienteId: input.clienteId,
      ahora: input.ahora,
    });
    return { ok: true, resultado };
  } catch (error) {
    if (error instanceof ClienteError) return { ok: false, codigo: error.codigo };
    console.error(
      "clientes: error inesperado al borrar",
      error instanceof Error ? error.name : "?",
    );
    return { ok: false, codigo: "error_base" };
  }
}

export interface ResumenBorrado {
  borrado: string[];
  conservado: string[];
  advertencias: string[];
}

const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;

/** Qué se borró, qué se conserva y a qué prestar atención (para mostrarle al dueño). */
export function resumenBorrado(r: ClienteBorrado): ResumenBorrado {
  if (r.yaBorrado) {
    return {
      borrado: ["Este cliente ya estaba borrado: no se tocó nada."],
      conservado: [],
      advertencias: [],
    };
  }
  const advertencias = [
    "Si guardaste audios, capturas o anotaciones de este cliente fuera de Turnia, borralas también: Turnia no puede hacerlo.",
  ];
  if (r.turnosFuturosActivos > 0) {
    advertencias.unshift(
      `${plural(r.turnosFuturosActivos, "turno futuro sigue", "turnos futuros siguen")} activo${r.turnosFuturosActivos === 1 ? "" : "s"} y no se cancelaron: ahora figuran como "Cliente eliminado". Cancelalos o avisá al cliente si hace falta.`,
    );
  }
  return {
    borrado: [
      "Su nombre y su teléfono.",
      `${plural(r.mensajesBorrados, "mensaje de la conversación", "mensajes de la conversación")} (el texto; se vacía el contenido).`,
      `El nombre y el teléfono en ${plural(r.turnosAnonimizados, "turno", "turnos")} (pasan a "Cliente eliminado").`,
    ],
    conservado: [
      "Los turnos (fecha, servicio, profesional, precio, seña y estado) para la agenda y la contabilidad.",
      "Los pagos de seña (solo importes e identificadores, sin datos personales).",
      "Qué mensajes hubo y cuándo (sin su texto).",
    ],
    advertencias,
  };
}

const ERRORES: Record<string, string> = {
  sin_confirmacion: `Para borrar tenés que escribir ${CONFIRMACION_BORRADO} en el cuadro de confirmación.`,
  solo_owner: "Solo el dueño del negocio puede borrar los datos de un cliente.",
  cliente_no_encontrado: "No encontramos ese cliente.",
  id_invalido: "No encontramos ese cliente.",
  sin_acceso: "No tenés acceso a ese cliente.",
  datos_invalidos: "No encontramos ese cliente.",
  error_base: "No pudimos borrar al cliente. Probá de nuevo.",
};

export function mensajeCliente(codigo: string): { tipo: "error"; texto: string } {
  return {
    tipo: "error",
    texto: Object.hasOwn(ERRORES, codigo)
      ? (ERRORES[codigo] as string)
      : "No pudimos completar la acción. Probá de nuevo.",
  };
}

/** Aviso para un `?e=` de la URL: solo códigos conocidos. */
export function avisoClienteDeUrl(e: string | undefined) {
  return e !== undefined && Object.hasOwn(ERRORES, e) ? mensajeCliente(e) : null;
}
