import { exigirEntornoProduccion } from "@turnia/core";
import { type LoginRuntime, verificarLoginsRuntime } from "@turnia/db";

export interface DepsArranque {
  verificarRoles?: (logins: readonly LoginRuntime[]) => Promise<void>;
}

/**
 * Chequeos de arranque de la web. Solo con `NODE_ENV=production`: (1) todas las variables obligatorias, con UN
 * mensaje que lista los nombres que faltan (nunca valores); (2) los logins de runtime (`DATABASE_URL`,
 * `AUTH_DATABASE_URL`) no son superusuario ni BYPASSRLS. Lanza si algo falla: el servidor no arranca.
 */
export async function verificarArranque(
  env: Record<string, string | undefined> = process.env,
  { verificarRoles = verificarLoginsRuntime }: DepsArranque = {},
): Promise<void> {
  if (env.NODE_ENV !== "production") return;
  exigirEntornoProduccion("web", env);
  await verificarRoles([
    { etiqueta: "DATABASE_URL", url: env.DATABASE_URL as string },
    { etiqueta: "AUTH_DATABASE_URL", url: env.AUTH_DATABASE_URL as string },
  ]);
}
