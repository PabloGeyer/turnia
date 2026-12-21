import { type Cambio, ConfigNegocioSchema } from "@turnia/core";
import { ConfigError, type EntidadDesactivada } from "@turnia/db";
import { z } from "zod";
import { mensajeErrorConfig } from "../../lib/asistente/errores";
import { validarPropuestaTamano } from "../../lib/asistente/limites";
import { puedeAplicar } from "../../lib/asistente/permisos";

/** Contexto que sale SIEMPRE de la sesión del servidor, nunca del cliente. */
export interface SesionAplicar {
  usuarioId: string;
  negocioId: string;
  rol: string;
}

export interface DepsAplicar {
  aplicarConfig(
    ctx: { usuarioId: string; negocioId: string },
    input: { propuesta: unknown; versionEsperada: string },
  ): Promise<{ version: string; cambios: Cambio[]; desactivados: EntidadDesactivada[] }>;
}

export type ResultadoAplicar =
  | { ok: true; version: string; cambios: Cambio[]; desactivados: EntidadDesactivada[] }
  | { ok: false; mensaje: string; detalles: string[] };

const MAX_LARGO_VERSION = 128;

/** Mensajes de Zod en español para los errores sin texto propio del esquema (tipos, claves de más). */
const errorEnEspanol = z.locales.es().localeError;

function fallo(codigo: string, mensajes: readonly string[] = []): ResultadoAplicar {
  return { ok: false, ...mensajeErrorConfig({ codigo, mensajes }) };
}

/**
 * Aplica una propuesta que viene del navegador. Es entrada no confiable: se limita su tamaño y se
 * RE-VALIDA con `ConfigNegocioSchema` (se aplica la copia parseada). El negocio y el usuario salen
 * de la sesión; cualquier otro campo de `entrada` se ignora. Solo el dueño llega a la base.
 */
export async function aplicarPropuesta(
  deps: DepsAplicar,
  sesion: SesionAplicar,
  entrada: { propuesta: unknown; version: unknown },
): Promise<ResultadoAplicar> {
  if (!puedeAplicar(sesion.rol)) return fallo("solo_owner");

  const version = entrada.version;
  if (typeof version !== "string" || version === "" || version.length > MAX_LARGO_VERSION) {
    return fallo("version_desactualizada");
  }

  const tamano = validarPropuestaTamano(entrada.propuesta);
  if (tamano) return { ok: false, mensaje: tamano, detalles: [] };

  const parsed = ConfigNegocioSchema.safeParse(entrada.propuesta, { error: errorEnEspanol });
  if (!parsed.success) {
    return fallo(
      "propuesta_invalida",
      parsed.error.issues.map((i) => {
        const ruta = i.path.map(String).join(".");
        return ruta ? `${ruta}: ${i.message}` : i.message;
      }),
    );
  }

  try {
    const r = await deps.aplicarConfig(
      { usuarioId: sesion.usuarioId, negocioId: sesion.negocioId },
      { propuesta: parsed.data, versionEsperada: version },
    );
    return { ok: true, version: r.version, cambios: r.cambios, desactivados: r.desactivados };
  } catch (error) {
    if (error instanceof ConfigError) return fallo(error.codigo, error.mensajes);
    return fallo("error_base");
  }
}
