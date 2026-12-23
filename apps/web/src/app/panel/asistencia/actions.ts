"use server";

import { redirect } from "next/navigation";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { marcarAsistenciaPanel } from "@/server/panel/asistencia";

/**
 * "¿Vino?" (S9). Server action: Next.js exige el mismo origen. El negocio y el usuario salen de la
 * SESIÓN; el `turnoId` solo nombra la fila y la base (RLS) decide si el negocio activo la ve.
 * Dueño y equipo pueden marcar.
 */
export async function marcarAsistenciaAction(formData: FormData): Promise<void> {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const marca = formData.get("marca");
  const estado = marca === "vino" ? "completado" : marca === "no_vino" ? "ausente" : null;
  if (estado === null) redirect("/panel?a=estado_invalido#vino");
  const r = await marcarAsistenciaPanel(
    getAppDb(),
    { usuarioId: usuario.id, negocioId: activo.id },
    { turnoId: String(formData.get("turnoId") ?? ""), estado, ahora: new Date() },
  );
  redirect(
    `/panel?a=${r.ok ? (estado === "completado" ? "marcado_vino" : "marcado_no_vino") : r.codigo}#vino`,
  );
}
