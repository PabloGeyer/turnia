import { listarNegocios } from "@turnia/db";
import { cookies, headers } from "next/headers";
import { getCurrentSession, hasVerifiedSession } from "../auth/session";
import { getAppDb } from "../db";
import { elegirNegocioActivo, NEGOCIO_ACTIVO_COOKIE } from "../negocios/activo";

export interface ContextoAsistente {
  usuarioId: string;
  negocioId: string;
  rol: string;
}

/**
 * Usuario verificado + negocio activo de ESTA petición, o `null` (sin redirects: lo usa el Route
 * Handler, que responde 401/409). El negocio sale de la cookie solo si el usuario pertenece a él.
 */
export async function contextoDeLaPeticion(): Promise<ContextoAsistente | null> {
  const session = await getCurrentSession(await headers());
  if (!session || !hasVerifiedSession(session)) return null;
  const negocios = await listarNegocios(getAppDb(), session.user.id);
  const activo = elegirNegocioActivo(negocios, (await cookies()).get(NEGOCIO_ACTIVO_COOKIE)?.value);
  return activo ? { usuarioId: session.user.id, negocioId: activo.id, rol: activo.rol } : null;
}
