"use server";

import { redirect } from "next/navigation";
import {
  confirmarCodigoPanel,
  encolarVerificacion,
  guardarCelularPanel,
  guardarPreferenciasPanel,
  pedirCodigoPanel,
  preferenciasDeFormulario,
  type ResultadoAlertas,
} from "@/server/alertas/panel";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";

/**
 * Server actions de las alertas (S6, S7). Next.js exige el mismo origen en los POST de acciones.
 * El usuario y el negocio salen de la SESIÓN, nunca del formulario. Solo el dueño: se corta acá y
 * la base lo vuelve a exigir (RLS y funciones `alertas_*`). El código de verificación no viaja
 * nunca en la URL ni en las respuestas.
 */
async function dueno() {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  if (activo.rol !== "owner") redirect("/panel/alertas?r=solo_owner");
  return { usuarioId: usuario.id, negocioId: activo.id };
}

function volver(r: ResultadoAlertas, ok: string): never {
  if (r.ok) redirect(`/panel/alertas?r=${ok}`);
  const i =
    r.intentosRestantes !== undefined
      ? `&i=${Math.min(Math.max(Math.trunc(r.intentosRestantes), 0), 5)}`
      : "";
  redirect(`/panel/alertas?r=${r.codigo}${i}`);
}

export async function guardarPreferenciasAction(formData: FormData): Promise<void> {
  const ctx = await dueno();
  const f = preferenciasDeFormulario(formData);
  if (!f.ok) redirect(`/panel/alertas?r=${f.codigo}`);
  volver(await guardarPreferenciasPanel(getAppDb(), ctx, f.cambios), "guardado");
}

export async function guardarCelularAction(formData: FormData): Promise<void> {
  const ctx = await dueno();
  volver(
    await guardarCelularPanel(getAppDb(), ctx, String(formData.get("celular") ?? "")),
    "celular_guardado",
  );
}

export async function pedirCodigoAction(): Promise<void> {
  const ctx = await dueno();
  volver(
    await pedirCodigoPanel(getAppDb(), ctx, { encolar: encolarVerificacion }),
    "codigo_enviado",
  );
}

export async function confirmarCodigoAction(formData: FormData): Promise<void> {
  const ctx = await dueno();
  volver(
    await confirmarCodigoPanel(getAppDb(), ctx, String(formData.get("codigo") ?? "")),
    "verificado",
  );
}
