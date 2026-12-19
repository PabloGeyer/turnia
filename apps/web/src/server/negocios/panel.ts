import { listarNegocios, type NegocioDelUsuario } from "@turnia/db";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getCurrentSession, hasVerifiedSession } from "@/server/auth/session";
import { getAppDb } from "@/server/db";
import { elegirNegocioActivo, NEGOCIO_ACTIVO_COOKIE } from "./activo";

export interface UsuarioDelPanel {
  id: string;
  nombre: string;
}

/** Verified usuario of the current request, or a redirect to /ingresar. */
export async function requireUsuarioVerificado(): Promise<UsuarioDelPanel> {
  const session = await getCurrentSession(await headers());
  if (!session || !hasVerifiedSession(session)) {
    redirect("/ingresar");
  }
  return { id: session.user.id, nombre: session.user.name || session.user.email };
}

export interface EstadoDelPanel {
  usuario: UsuarioDelPanel;
  negocios: NegocioDelUsuario[];
  activo: NegocioDelUsuario | null;
}

export async function cargarPanel(): Promise<EstadoDelPanel> {
  const usuario = await requireUsuarioVerificado();
  const negocios = await listarNegocios(getAppDb(), usuario.id);
  const preferido = (await cookies()).get(NEGOCIO_ACTIVO_COOKIE)?.value;
  return { usuario, negocios, activo: elegirNegocioActivo(negocios, preferido) };
}
