import { schema, withTenant, ZONA_HORARIA_POR_DEFECTO } from "@turnia/db";
import { eq } from "drizzle-orm";
import type { Ctx, Db } from "../conversaciones/bandeja";

/** Zona horaria del negocio activo (la de `config_turnos`; la de Buenos Aires si todavía no tiene configuración). */
export async function leerZonaNegocio(db: Db, ctx: Ctx): Promise<string> {
  const filas = await withTenant(db, ctx, (tx) =>
    tx
      .select({ zonaHoraria: schema.configTurnos.zonaHoraria })
      .from(schema.configTurnos)
      .where(eq(schema.configTurnos.negocioId, ctx.negocioId)),
  );
  return filas[0]?.zonaHoraria ?? ZONA_HORARIA_POR_DEFECTO;
}

const formateadores = new Map<string, Intl.DateTimeFormat>();

function formateador(zona: string): Intl.DateTimeFormat {
  let f = formateadores.get(zona);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("es-AR", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: zona,
      });
    } catch {
      // Una zona que el runtime no conoce no tira abajo la página: se usa la de por defecto.
      return formateador(ZONA_HORARIA_POR_DEFECTO);
    }
    formateadores.set(zona, f);
  }
  return f;
}

/** Fecha y hora en la hora local del negocio (`zona`, IANA). */
export function formatearFechaHora(fecha: Date, zona: string): string {
  return formateador(zona).format(fecha);
}
