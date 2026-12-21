"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { claveTokensDesdeEnv } from "@/server/pagos/clave";
import { prepararConexion, redirectUriDesdeEnv } from "@/server/pagos/conectar";
import { desconectarCuenta } from "@/server/pagos/cuenta";
import { COOKIE_ESTADO_OAUTH, opcionesCookieEstado } from "@/server/pagos/estado-oauth";
import { proveedorPagos } from "@/server/pagos/proveedor";

/**
 * Server actions: Next.js ya exige el mismo origen (compara `Origin` con `Host`) en los POST de
 * acciones. El usuario y el negocio salen de la sesión, nunca del formulario.
 */
export async function conectarMpAction(): Promise<void> {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");

  let destino: string;
  try {
    const r = prepararConexion({
      usuarioId: usuario.id,
      negocioId: activo.id,
      rol: activo.rol,
      proveedor: proveedorPagos().proveedor,
      clientId: process.env.MP_CLIENT_ID?.trim() ?? "",
      redirectUri: redirectUriDesdeEnv(process.env),
      clave: claveTokensDesdeEnv(process.env),
      ahora: new Date(),
    });
    if (!r.ok) {
      destino = `/panel/pagos?mp=${r.codigo}`;
    } else {
      (await cookies()).set(COOKIE_ESTADO_OAUTH, r.cookie, opcionesCookieEstado());
      destino = r.url;
    }
  } catch {
    destino = "/panel/pagos?mp=config";
  }
  redirect(destino);
}

export async function desconectarMpAction(): Promise<void> {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  if (activo.rol !== "owner") redirect("/panel/pagos?mp=solo_owner");
  let destino = "/panel/pagos?mp=desconectado";
  try {
    await desconectarCuenta(getAppDb(), { usuarioId: usuario.id, negocioId: activo.id });
  } catch {
    destino = "/panel/pagos?mp=error";
  }
  redirect(destino);
}
