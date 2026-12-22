"use server";

import { redirect } from "next/navigation";
import { borrarClientePanel } from "@/server/clientes/panel";
import { esUuid } from "@/server/conversaciones/bandeja";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";

/**
 * Borra los datos de un cliente (S9). Server action: mismo origen exigido por Next.js; el negocio y
 * el rol salen de la sesión. Exige la confirmación escrita y ser dueño (la base lo vuelve a exigir).
 */
export async function borrarClienteAction(formData: FormData): Promise<void> {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const id = String(formData.get("clienteId") ?? "");
  if (!esUuid(id)) redirect("/panel/clientes?e=id_invalido");
  if (activo.rol !== "owner") redirect("/panel/clientes?e=solo_owner");

  const r = await borrarClientePanel(
    getAppDb(),
    { usuarioId: usuario.id, negocioId: activo.id },
    {
      clienteId: id,
      confirmacion: String(formData.get("confirmacion") ?? ""),
      ahora: new Date(),
    },
  );
  if (!r.ok) {
    redirect(
      r.codigo === "sin_confirmacion"
        ? `/panel/clientes/${id}/borrar?e=${r.codigo}`
        : `/panel/clientes?e=${r.codigo}`,
    );
  }
  const x = r.resultado;
  const n = (v: number) => Math.min(Math.max(Math.trunc(v), 0), 100000);
  redirect(
    `/panel/clientes?borrado=1&t=${n(x.turnosAnonimizados)}&f=${n(x.turnosFuturosActivos)}&m=${n(x.mensajesBorrados)}&ya=${x.yaBorrado ? 1 : 0}`,
  );
}
