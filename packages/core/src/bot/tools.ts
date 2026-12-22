import { z } from "zod";

/**
 * Esquemas de las tools del bot de WhatsApp (S3, S4, S7), compartidos por el agente (packages/ai)
 * y el worker. Solo validan la forma de los argumentos: no hay lógica de negocio acá, las tools
 * se ejecutan en el worker, que valida permisos y negocio (el modelo nunca toca la base).
 * Fechas y horas son LOCALES del negocio (sin zona). Los mensajes están en español: se
 * devuelven al modelo para que corrija.
 */

const MSG_CONTROL = "El texto no puede tener caracteres de control";
const MSG_FECHA = "La fecha debe ser AAAA-MM-DD (por ejemplo 2026-12-24)";
const MSG_INICIO = "El inicio debe ser AAAA-MM-DDTHH:MM (por ejemplo 2026-12-24T15:30)";
const MSG_NUEVO_INICIO = "El nuevo inicio debe ser AAAA-MM-DDTHH:MM (por ejemplo 2026-12-24T15:30)";
const MSG_ID = "El turno debe identificarse con un id válido";
const MSG_PROFESIONAL = "Indicá el profesional o «cualquiera»";

/** Rango máximo de una consulta de disponibilidad, en días (inclusive). */
export const MAX_RANGO_DISPONIBILIDAD_DIAS = 31;

function errorObjeto(iss: { code: string; keys?: string[] }): string | undefined {
  if (iss.code === "unrecognized_keys") {
    return `Campos desconocidos: ${(iss.keys ?? []).map((k) => `«${k}»`).join(", ")}`;
  }
  return undefined;
}

function sinControl(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return false;
  }
  return true;
}

function texto(vacioMsg: string, max: number, largoMsg: string) {
  return z
    .string({ error: vacioMsg })
    .trim()
    .min(1, vacioMsg)
    .max(max, largoMsg)
    .refine(sinControl, MSG_CONTROL);
}

function diaValido(y: number, mo: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

const fechaLocal = z.string({ error: MSG_FECHA }).refine((v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return !!m && diaValido(Number(m[1]), Number(m[2]), Number(m[3]));
}, MSG_FECHA);

function fechaHoraLocal(msg: string) {
  return z.string({ error: msg }).refine((v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
    return !!m && diaValido(Number(m[1]), Number(m[2]), Number(m[3]));
  }, msg);
}

const servicio = texto("Indicá el servicio", 80, "El servicio no puede superar los 80 caracteres");

/** Clave o nombre de un profesional, o «cualquiera». */
const profesional = texto(MSG_PROFESIONAL, 80, "El profesional no puede superar los 80 caracteres");

const turnoId = z.uuid({ error: MSG_ID });

export const ConsultarDisponibilidadSchema = z
  .strictObject(
    {
      servicio,
      profesional: profesional.optional(),
      desde: fechaLocal,
      hasta: fechaLocal.optional(),
    },
    { error: errorObjeto },
  )
  .superRefine((v, ctx) => {
    if (v.hasta === undefined) return;
    if (v.hasta < v.desde) {
      ctx.addIssue({
        code: "custom",
        path: ["hasta"],
        message: "«hasta» no puede ser anterior a «desde»",
      });
      return;
    }
    const dias =
      (Date.parse(`${v.hasta}T00:00:00Z`) - Date.parse(`${v.desde}T00:00:00Z`)) / 86_400_000;
    if (dias + 1 > MAX_RANGO_DISPONIBILIDAD_DIAS) {
      ctx.addIssue({
        code: "custom",
        path: ["hasta"],
        message: `El rango no puede superar los ${MAX_RANGO_DISPONIBILIDAD_DIAS} días`,
      });
    }
  });
export type ConsultarDisponibilidadArgs = z.output<typeof ConsultarDisponibilidadSchema>;

export const ReservarTurnoSchema = z.strictObject(
  {
    servicio,
    profesional,
    inicio: fechaHoraLocal(MSG_INICIO),
    nombreCliente: texto(
      "El nombre no puede estar vacío",
      80,
      "El nombre no puede superar los 80 caracteres",
    ).optional(),
  },
  { error: errorObjeto },
);
export type ReservarTurnoArgs = z.output<typeof ReservarTurnoSchema>;

export const ReprogramarTurnoSchema = z.strictObject(
  { turnoId: turnoId.optional(), nuevoInicio: fechaHoraLocal(MSG_NUEVO_INICIO) },
  { error: errorObjeto },
);
export type ReprogramarTurnoArgs = z.output<typeof ReprogramarTurnoSchema>;

export const CancelarTurnoSchema = z.strictObject(
  { turnoId: turnoId.optional() },
  { error: errorObjeto },
);
export type CancelarTurnoArgs = z.output<typeof CancelarTurnoSchema>;

export const TEMAS_INFO = [
  "direccion",
  "medios_de_pago",
  "datos_utiles",
  "horarios",
  "servicios",
] as const;
export const ConsultarInfoSchema = z.strictObject(
  {
    tema: z
      .enum(TEMAS_INFO, {
        error: "El tema debe ser: direccion, medios_de_pago, datos_utiles, horarios o servicios",
      })
      .optional(),
  },
  { error: errorObjeto },
);
export type ConsultarInfoArgs = z.output<typeof ConsultarInfoSchema>;

export const DerivarAPersonaSchema = z.strictObject(
  {
    motivo: texto(
      "Indicá el motivo de la derivación",
      300,
      "El motivo no puede superar los 300 caracteres",
    ),
  },
  { error: errorObjeto },
);
export type DerivarAPersonaArgs = z.output<typeof DerivarAPersonaSchema>;

/** Las tools del bot por nombre (el nombre que ve el modelo). */
export const TOOLS_BOT = {
  consultarDisponibilidad: ConsultarDisponibilidadSchema,
  reservarTurno: ReservarTurnoSchema,
  reprogramarTurno: ReprogramarTurnoSchema,
  cancelarTurno: CancelarTurnoSchema,
  consultarInfo: ConsultarInfoSchema,
  derivarAPersona: DerivarAPersonaSchema,
} as const;
export type NombreToolBot = keyof typeof TOOLS_BOT;
