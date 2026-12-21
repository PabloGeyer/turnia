"use server";

import { aplicarConfig } from "@turnia/db";
import { redirect } from "next/navigation";
import { aplicarPropuesta, type ResultadoAplicar } from "../../../server/asistente/aplicar";
import { getAppDb } from "../../../server/db";
import { cargarPanel } from "../../../server/negocios/panel";

/**
 * Aplica la propuesta que el comerciante confirmó. El negocio activo y el rol salen de la sesión
 * del servidor; la propuesta del cliente se re-valida y `aplicarConfig` vuelve a exigir ser dueño.
 */
export async function aplicarCambiosAction(
  propuesta: unknown,
  version: unknown,
): Promise<ResultadoAplicar> {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  return aplicarPropuesta(
    { aplicarConfig: (ctx, input) => aplicarConfig(getAppDb(), ctx, input) },
    { usuarioId: usuario.id, negocioId: activo.id, rol: activo.rol },
    { propuesta, version },
  );
}
