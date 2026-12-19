import {
  NEGOCIO_NOMBRE_MAX,
  NEGOCIO_RUBRO_MAX,
  type NegocioDelUsuario,
  NegocioInvalidoError,
} from "@turnia/db";

/**
 * The active negocio is a per-browser *preference*, not an authorization
 * token: every request re-reads the usuario's negocios (RLS-scoped) and only
 * honors the cookie when it names one of them.
 */
export const NEGOCIO_ACTIVO_COOKIE = "turnia_negocio";

const UN_ANIO_EN_SEGUNDOS = 60 * 60 * 24 * 365;

export function negocioActivoCookieOptions(nodeEnv: string | undefined = process.env.NODE_ENV) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: nodeEnv === "production",
    path: "/",
    maxAge: UN_ANIO_EN_SEGUNDOS,
  };
}

/** The negocio named by the cookie if the usuario belongs to it, else the first one. */
export function elegirNegocioActivo<T extends Pick<NegocioDelUsuario, "id">>(
  negocios: readonly T[],
  preferidoId: string | undefined,
): T | null {
  const preferido = preferidoId ? negocios.find((n) => n.id === preferidoId) : undefined;
  return preferido ?? negocios[0] ?? null;
}

export function puedeSeleccionar(
  negocios: readonly Pick<NegocioDelUsuario, "id">[],
  negocioId: string,
): boolean {
  return negocioId !== "" && negocios.some((n) => n.id === negocioId);
}

export type CodigoErrorNegocio = "nombre" | "rubro" | "general";

/** Short code carried in `?error=`; never leaks internal errors. */
export function codigoErrorNegocio(error: unknown): CodigoErrorNegocio {
  return error instanceof NegocioInvalidoError ? error.campo : "general";
}

const MENSAJES: Record<CodigoErrorNegocio, string> = {
  nombre: `Revisá el nombre: tiene que tener entre 1 y ${NEGOCIO_NOMBRE_MAX} caracteres.`,
  rubro: `Revisá el rubro: tiene que tener entre 1 y ${NEGOCIO_RUBRO_MAX} caracteres.`,
  general: "No pudimos crear el negocio. Probá de nuevo.",
};

/**
 * Message for a `?error=` code. Unknown values yield null, so a crafted link
 * cannot put arbitrary text in the page.
 */
export function mensajeErrorNegocio(codigo: string | undefined): string | null {
  return codigo !== undefined && Object.hasOwn(MENSAJES, codigo)
    ? MENSAJES[codigo as CodigoErrorNegocio]
    : null;
}
