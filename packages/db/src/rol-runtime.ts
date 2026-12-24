import { Pool } from "pg";

export class RolRuntimePeligrosoError extends Error {
  override readonly name = "RolRuntimePeligrosoError";
}

export interface LoginRuntime {
  /** Nombre de la variable de entorno (p. ej. `DATABASE_URL`): es lo que se informa, nunca la URL. */
  etiqueta: string;
  url: string;
}

/**
 * Arranque en producción: cada login de runtime (web: DATABASE_URL y AUTH_DATABASE_URL; worker:
 * WORKER_DATABASE_URL y BOT_DATABASE_URL) tiene que ser un rol SIN `SUPERUSER` ni `BYPASSRLS`. Con cualquiera
 * de los dos, Postgres ignora las políticas de RLS y el aislamiento entre negocios deja de existir sin que nada
 * falle. Consulta `pg_roles` por `current_user`, junta todos los problemas y lanza UN error; la URL (que lleva
 * la contraseña) nunca aparece en el mensaje.
 */
export async function verificarLoginsRuntime(
  logins: readonly LoginRuntime[],
  opciones: { timeoutMs?: number } = {},
): Promise<void> {
  const problemas: string[] = [];
  for (const { etiqueta, url } of logins) {
    const pool = new Pool({
      connectionString: url,
      max: 1,
      connectionTimeoutMillis: opciones.timeoutMs ?? 10_000,
    });
    pool.on("error", () => {});
    try {
      const { rows } = await pool.query<{ rol: string; rolsuper: boolean; rolbypassrls: boolean }>(
        `select current_user as rol, r.rolsuper, r.rolbypassrls
           from pg_roles r where r.rolname = current_user`,
      );
      const fila = rows[0];
      if (!fila) {
        problemas.push(`${etiqueta}: no se pudo leer el rol de la conexión en pg_roles`);
        continue;
      }
      const privilegios = [
        fila.rolsuper ? "SUPERUSER" : null,
        fila.rolbypassrls ? "BYPASSRLS" : null,
      ]
        .filter((p) => p !== null)
        .join(" y ");
      if (privilegios) problemas.push(`${etiqueta} (rol "${fila.rol}": ${privilegios})`);
    } catch (error) {
      const motivo = error instanceof Error ? error.message : "error desconocido";
      problemas.push(`${etiqueta}: no se pudo verificar el rol (${motivo})`);
    } finally {
      await pool.end().catch(() => {});
    }
  }
  if (problemas.length > 0) {
    throw new RolRuntimePeligrosoError(
      `Logins de base de datos no permitidos en producción: ${problemas.join("; ")}. ` +
        "Los logins de runtime deben ser roles con GRANT turnia_app / turnia_auth / turnia_worker, sin SUPERUSER ni " +
        "BYPASSRLS (packages/db/scripts/bootstrap-roles.sql, docs/DEPLOY.md).",
    );
  }
}
