"use server";

import { redirect } from "next/navigation";
import {
  devolverAlBotPanel,
  esUuid,
  responderPanel,
  tomarPanel,
} from "@/server/conversaciones/bandeja";
import { encolarMensajePersona } from "@/server/conversaciones/cola";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";

/**
 * Server actions de la bandeja (Next.js exige el mismo origen). El usuario y el negocio salen de la
 * SESIÓN (`cargarPanel`), nunca del formulario: el `conversacionId` solo nombra la fila y la base
 * (RLS) decide si el negocio activo puede verla.
 */
async function contexto(formData: FormData) {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const id = String(formData.get("conversacionId") ?? "");
  if (!esUuid(id)) redirect("/panel/conversaciones?r=id_invalido");
  return { ctx: { usuarioId: usuario.id, negocioId: activo.id }, id };
}

const volver = (id: string, r: string) => `/panel/conversaciones/${id}?r=${r}`;

export async function tomarAction(formData: FormData): Promise<void> {
  const { ctx, id } = await contexto(formData);
  const r = await tomarPanel(getAppDb(), ctx, id, new Date());
  redirect(volver(id, r.ok ? "tomada" : r.codigo));
}

export async function devolverAction(formData: FormData): Promise<void> {
  const { ctx, id } = await contexto(formData);
  const r = await devolverAlBotPanel(getAppDb(), ctx, id);
  redirect(volver(id, r.ok ? "devuelta" : r.codigo));
}

export async function responderAction(formData: FormData): Promise<void> {
  const { ctx, id } = await contexto(formData);
  const r = await responderPanel(
    getAppDb(),
    ctx,
    { conversacionId: id, contenido: String(formData.get("contenido") ?? "") },
    { ahora: new Date(), encolar: encolarMensajePersona },
  );
  redirect(volver(id, r.ok ? (r.encolado ? "enviado" : "guardado") : r.codigo));
}
