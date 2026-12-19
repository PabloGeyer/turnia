"use server";

import { crearNegocio, listarNegocios } from "@turnia/db";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAppDb } from "@/server/db";
import {
  mensajeErrorNegocio,
  NEGOCIO_ACTIVO_COOKIE,
  negocioActivoCookieOptions,
  puedeSeleccionar,
} from "@/server/negocios/activo";
import { requireUsuarioVerificado } from "@/server/negocios/panel";

export async function crearNegocioAction(formData: FormData) {
  const usuario = await requireUsuarioVerificado();
  const volverA =
    String(formData.get("volverA") ?? "") === "panel" ? "/panel" : "/panel/negocios/nuevo";

  let negocioId: string;
  try {
    negocioId = await crearNegocio(getAppDb(), usuario.id, {
      nombre: String(formData.get("nombre") ?? ""),
      rubro: String(formData.get("rubro") ?? ""),
    });
  } catch (error) {
    redirect(`${volverA}?error=${encodeURIComponent(mensajeErrorNegocio(error))}`);
  }

  (await cookies()).set(NEGOCIO_ACTIVO_COOKIE, negocioId, negocioActivoCookieOptions());
  redirect("/panel");
}

export async function seleccionarNegocioAction(formData: FormData) {
  const usuario = await requireUsuarioVerificado();
  const negocioId = String(formData.get("negocioId") ?? "");

  // Only negocios the usuario belongs to (per RLS) can become active; anything
  // else is ignored and the current selection stays as it was.
  const negocios = await listarNegocios(getAppDb(), usuario.id);
  if (puedeSeleccionar(negocios, negocioId)) {
    (await cookies()).set(NEGOCIO_ACTIVO_COOKIE, negocioId, negocioActivoCookieOptions());
  }
  redirect("/panel");
}
