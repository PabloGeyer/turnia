import { z } from "zod";
import { normalizarTelefonoAR } from "../bot/telefono.js";
import { DIAS } from "../config/schema.js";

/**
 * Preferencias de alertas del dueño (S3, S6, S7). Cada alerta se puede apagar.
 * Defaults: todo activo salvo el resumen semanal (usa IA, S7 no lo marca «Recomendado»).
 * La verificación del celular la hace el worker con un código por WhatsApp; este esquema solo
 * garantiza que no haya «verificado» sin celular (cambiar el celular debe volver a pedirla).
 */

const MSG_HORA = "La hora debe tener formato HH:MM (por ejemplo 09:30)";
const MSG_BOOL = "Debe ser verdadero o falso";
const MSG_CELULAR =
  "El celular debe ser un número argentino válido (por ejemplo +54 9 11 5555-0000)";
const MSG_DIA = "El día debe ser lun, mar, mie, jue, vie, sab o dom";
const MSG_VERIFICADO = "Para verificar el celular primero hay que cargarlo";

function errorObjeto(iss: { code: string; keys?: string[] }): string | undefined {
  if (iss.code === "unrecognized_keys") {
    return `Campos desconocidos: ${(iss.keys ?? []).map((k) => `«${k}»`).join(", ")}`;
  }
  return undefined;
}

const bool = z.boolean({ error: MSG_BOOL });
const hora = z.string({ error: MSG_HORA }).regex(/^([01]\d|2[0-3]):[0-5]\d$/, MSG_HORA);

const celular = z.string({ error: MSG_CELULAR }).transform((v, ctx) => {
  const r = normalizarTelefonoAR(v);
  if (!r.ok) {
    ctx.addIssue({ code: "custom", message: MSG_CELULAR });
    return z.NEVER;
  }
  return r.e164;
});

export const PreferenciasAlertasSchema = z
  .strictObject(
    {
      /** Celular personal del dueño, normalizado a E.164. */
      celularDueno: celular.optional(),
      celularVerificado: bool.default(false),
      senaRecibida: bool.default(true),
      turnoCancelado: bool.default(true),
      resumenDiario: z
        .strictObject(
          { activo: bool.default(true), hora: hora.default("08:00") },
          { error: errorObjeto },
        )
        .prefault({}),
      resumenSemanal: z
        .strictObject(
          {
            activo: bool.default(false),
            dia: z.enum(DIAS, { error: MSG_DIA }).default("lun"),
            hora: hora.default("09:00"),
          },
          { error: errorObjeto },
        )
        .prefault({}),
      algoAndaMal: bool.default(true),
    },
    { error: errorObjeto },
  )
  .refine((p) => !p.celularVerificado || p.celularDueno !== undefined, {
    message: MSG_VERIFICADO,
    path: ["celularVerificado"],
  });

export type PreferenciasAlertas = z.output<typeof PreferenciasAlertasSchema>;
export type PreferenciasAlertasEntrada = z.input<typeof PreferenciasAlertasSchema>;
