import { z } from "zod";
import { ZONA_HORARIA_POR_DEFECTO } from "../turnos/types.js";

/** Días de la semana en el orden en que se muestran (lunes primero). */
export const DIAS = ["lun", "mar", "mie", "jue", "vie", "sab", "dom"] as const;
export type DiaClave = (typeof DIAS)[number];

export const NOMBRE_DIA: Record<DiaClave, string> = {
  lun: "lunes",
  mar: "martes",
  mie: "miércoles",
  jue: "jueves",
  vie: "viernes",
  sab: "sábado",
  dom: "domingo",
};

const MSG_HORA = "La hora debe tener formato HH:MM (por ejemplo 09:30)";
const MSG_FECHA = "La fecha debe ser AAAA-MM-DD o AAAA-MM-DDTHH:MM (por ejemplo 2026-12-24)";
const MSG_SLUG =
  "La clave debe tener solo minúsculas, números y guiones (por ejemplo «corte-barba»)";

const HORA_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const hora = z.string({ error: MSG_HORA }).regex(HORA_RE, MSG_HORA);
/** Fin de franja: además admite "24:00" (medianoche). */
const horaFin = z
  .string({ error: MSG_HORA })
  .refine((v) => HORA_RE.test(v) || v === "24:00", MSG_HORA);

const MSG_CLAVE_LARGA = "La clave no puede superar los 80 caracteres";
const MSG_NOMBRE_LARGO = "El nombre no puede superar los 80 caracteres";
const MSG_CONTROL = "El texto no puede tener caracteres de control";

const clave = z
  .string({ error: MSG_SLUG })
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, MSG_SLUG)
  .max(80, MSG_CLAVE_LARGA);

/** Sin caracteres de control (incluye NUL, saltos de línea y tabulaciones). */
function sinControl(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/** Tope en pesos de precios y señas fijas. */
const MAX_PESOS = 10_000_000;

function entero(msg: string, min: number) {
  return z.number({ error: msg }).int(msg).min(min, msg);
}

export const FranjaSchema = z
  .strictObject({ desde: hora, hasta: horaFin }, { error: errorObjeto })
  .superRefine((f, ctx) => {
    if (f.desde >= f.hasta) {
      ctx.addIssue({
        code: "custom",
        message: `La franja ${f.desde}–${f.hasta} es inválida: «desde» tiene que ser anterior a «hasta»`,
      });
    }
  });
export type FranjaConfig = z.output<typeof FranjaSchema>;

function errorObjeto(iss: { code: string; keys?: string[] }): string | undefined {
  if (iss.code === "unrecognized_keys") {
    return `Campos desconocidos: ${(iss.keys ?? []).map((k) => `«${k}»`).join(", ")}`;
  }
  return undefined;
}

const franjas = z.array(FranjaSchema);

/** Franjas por día de la semana; un día ausente (o vacío) es un día cerrado. */
export const HorariosSchema = z.strictObject(
  {
    lun: franjas.optional(),
    mar: franjas.optional(),
    mie: franjas.optional(),
    jue: franjas.optional(),
    vie: franjas.optional(),
    sab: franjas.optional(),
    dom: franjas.optional(),
  },
  { error: errorObjeto },
);
export type HorariosConfig = z.output<typeof HorariosSchema>;

const SenaTipoServicio = z.enum(["heredar", "ninguna", "fija", "porcentaje"], {
  error: "El tipo de seña del servicio debe ser heredar, ninguna, fija o porcentaje",
});
const SenaTipoNegocio = z.enum(["ninguna", "fija", "porcentaje"], {
  error: "El tipo de seña debe ser ninguna, fija o porcentaje",
});

/** Espeja los CHECK `*_sena_check` de la base. */
function validarValorSena(
  tipo: string,
  valor: number | undefined,
  ctx: z.RefinementCtx,
  esServicio: boolean,
): void {
  const entero = valor !== undefined && Number.isInteger(valor);
  const problema = (message: string) => ctx.addIssue({ code: "custom", message, path: ["valor"] });
  if (tipo === "fija") {
    if (!entero || (valor as number) <= 0) problema("La seña fija necesita un monto mayor a 0");
    else if ((valor as number) > MAX_PESOS) problema("La seña fija no puede superar $10.000.000");
  } else if (tipo === "porcentaje") {
    if (!entero || (valor as number) < 1 || (valor as number) > 100) {
      problema("La seña en porcentaje debe estar entre 1 y 100");
    }
  } else if (valor !== undefined) {
    problema(
      esServicio
        ? "Si el servicio hereda la seña o no lleva, no se puede indicar un valor"
        : "Sin seña no se puede indicar un valor",
    );
  }
}

export const SenaNegocioSchema = z
  .strictObject(
    {
      tipo: SenaTipoNegocio,
      valor: z.number({ error: "El valor de la seña debe ser un número" }).optional(),
      reembolsableHastaHoras: entero(
        "Las horas de reembolso deben ser un número entero mayor o igual a 0",
        0,
      )
        .max(720, "Las horas de reembolso no pueden superar las 720")
        .default(24),
    },
    { error: errorObjeto },
  )
  .superRefine((s, ctx) => validarValorSena(s.tipo, s.valor, ctx, false));
export type SenaNegocioConfig = z.output<typeof SenaNegocioSchema>;

export const SenaServicioSchema = z
  .strictObject(
    {
      tipo: SenaTipoServicio,
      valor: z.number({ error: "El valor de la seña debe ser un número" }).optional(),
    },
    { error: errorObjeto },
  )
  .superRefine((s, ctx) => validarValorSena(s.tipo, s.valor, ctx, true));

export const ServicioSchema = z.strictObject(
  {
    clave,
    nombre: z
      .string({ error: "El servicio necesita un nombre" })
      .trim()
      .min(1, "El servicio necesita un nombre")
      .max(80, MSG_NOMBRE_LARGO)
      .refine(sinControl, MSG_CONTROL),
    duracionMin: z
      .number({ error: MSG_DURACION() })
      .int(MSG_DURACION())
      .positive(MSG_DURACION())
      .max(1440, "La duración no puede superar los 1440 minutos (24 h)")
      .refine((n) => n % 5 === 0, MSG_DURACION()),
    precio: entero("El precio debe ser un número entero de pesos, mayor o igual a 0", 0).max(
      MAX_PESOS,
      "El precio no puede superar $10.000.000",
    ),
    margenMin: entero("El margen debe ser un número entero de minutos, mayor o igual a 0", 0)
      .max(240, "El margen no puede superar los 240 minutos")
      .default(0),
    sena: SenaServicioSchema.default({ tipo: "heredar" }),
    activo: z.boolean().default(true),
  },
  { error: errorObjeto },
);
export type ServicioConfig = z.output<typeof ServicioSchema>;

function MSG_DURACION(): string {
  return "La duración debe ser un número entero de minutos, mayor a 0 y múltiplo de 5";
}

const DiaFranco = z.enum(DIAS, {
  error: "Los francos deben ser días: lun, mar, mie, jue, vie, sab o dom",
});

export const ProfesionalSchema = z.strictObject(
  {
    clave,
    nombre: z
      .string({ error: "El profesional necesita un nombre" })
      .trim()
      .min(1, "El profesional necesita un nombre")
      .max(80, MSG_NOMBRE_LARGO)
      .refine(sinControl, MSG_CONTROL),
    servicios: z.array(clave),
    /** Si está presente (aunque vacío), reemplaza a los horarios del negocio. */
    horarios: HorariosSchema.optional(),
    /** Días de la semana de franco. */
    francos: z.array(DiaFranco).default([]),
    activo: z.boolean().default(true),
  },
  { error: errorObjeto },
);
export type ProfesionalConfig = z.output<typeof ProfesionalSchema>;

function fechaValida(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d))?$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
const fecha = z.string({ error: MSG_FECHA }).refine(fechaValida, MSG_FECHA);

export const BloqueoSchema = z
  .strictObject(
    {
      /** Fecha local ("AAAA-MM-DD", día completo) o fecha y hora local ("AAAA-MM-DDTHH:MM"). */
      desde: fecha,
      hasta: fecha,
      /** Clave de un profesional; ausente = todo el negocio. */
      profesional: clave.optional(),
      motivo: z
        .string()
        .trim()
        .max(200, "El motivo no puede superar los 200 caracteres")
        .refine(sinControl, MSG_CONTROL)
        .default(""),
    },
    { error: errorObjeto },
  )
  .superRefine((b, ctx) => {
    if (!fechaValida(b.desde) || !fechaValida(b.hasta)) return;
    const conHoraD = b.desde.includes("T");
    const conHoraH = b.hasta.includes("T");
    if (conHoraD !== conHoraH) {
      ctx.addIssue({
        code: "custom",
        message: "El bloqueo tiene que usar fechas o fecha y hora en ambos extremos, no mezclados",
      });
      return;
    }
    const invertido = conHoraD ? b.hasta <= b.desde : b.hasta < b.desde;
    if (invertido) {
      ctx.addIssue({
        code: "custom",
        message: `El bloqueo termina antes de empezar (${b.desde} → ${b.hasta})`,
      });
    }
  });
export type BloqueoConfig = z.output<typeof BloqueoSchema>;

function zonaValida(z: string): boolean {
  try {
    new Intl.DateTimeFormat("es-AR", { timeZone: z });
    return true;
  } catch {
    return false;
  }
}

function chequearSuperposiciones(
  h: HorariosConfig,
  ctx: z.RefinementCtx,
  path: (string | number)[],
  dueno: string,
): void {
  for (const dia of DIAS) {
    const lista = h[dia];
    if (!Array.isArray(lista)) continue;
    const orden = lista
      .filter((f) => HORA_RE.test(f?.desde ?? "") && typeof f?.hasta === "string")
      .sort((a, b) => (a.desde < b.desde ? -1 : a.desde > b.desde ? 1 : 0));
    for (let i = 1; i < orden.length; i++) {
      const a = orden[i - 1] as FranjaConfig;
      const b = orden[i] as FranjaConfig;
      if (b.desde < a.hasta) {
        ctx.addIssue({
          code: "custom",
          path: [...path, dia],
          message: `Las franjas ${a.desde}–${a.hasta} y ${b.desde}–${b.hasta} del ${NOMBRE_DIA[dia]}${dueno} se superponen`,
        });
      }
    }
  }
}

function repetidas(
  items: readonly { clave: string }[],
  ctx: z.RefinementCtx,
  campo: string,
  etiqueta: string,
): void {
  const vistas = new Set<string>();
  items.forEach((it, i) => {
    if (vistas.has(it.clave)) {
      ctx.addIssue({
        code: "custom",
        path: [campo, i, "clave"],
        message: `La clave de ${etiqueta} «${it.clave}» está repetida`,
      });
    }
    vistas.add(it.clave);
  });
}

/** Medios de pago de la lista cerrada; «otro» se acompaña de `otroMedioDePago`. */
export const MEDIOS_DE_PAGO = [
  "efectivo",
  "debito",
  "credito",
  "transferencia",
  "mercadopago",
  "otro",
] as const;
export type MedioDePago = (typeof MEDIOS_DE_PAGO)[number];

/** Tope de datos útiles (preguntas frecuentes) por negocio. */
export const MAX_DATOS_UTILES = 30;

function textoInfo(vacioMsg: string, max: number, largoMsg: string) {
  return z
    .string({ error: vacioMsg })
    .trim()
    .min(1, vacioMsg)
    .max(max, largoMsg)
    .refine(sinControl, MSG_CONTROL);
}

export const DatoUtilSchema = z.strictObject(
  {
    pregunta: textoInfo(
      "El dato útil necesita una pregunta",
      200,
      "La pregunta no puede superar los 200 caracteres",
    ),
    respuesta: textoInfo(
      "El dato útil necesita una respuesta",
      1000,
      "La respuesta no puede superar los 1000 caracteres",
    ),
  },
  { error: errorObjeto },
);
export type DatoUtilConfig = z.output<typeof DatoUtilSchema>;

/**
 * Info del negocio que el bot de WhatsApp puede decir (S8): el bot nunca inventa lo que no esté acá.
 * Se edita charlando con el asistente. `info` es opcional en `ConfigNegocio` para que las configs
 * guardadas antes de la Fase 5 sigan siendo válidas; ausente equivale a `infoVacia()` (ver `infoDe`).
 */
export const InfoNegocioSchema = z
  .strictObject(
    {
      direccion: textoInfo(
        "La dirección no puede estar vacía",
        200,
        "La dirección no puede superar los 200 caracteres",
      ).optional(),
      comoLlegar: textoInfo(
        "«Cómo llegar» no puede estar vacío",
        500,
        "«Cómo llegar» no puede superar los 500 caracteres",
      ).optional(),
      mediosDePago: z
        .array(
          z.enum(MEDIOS_DE_PAGO, {
            error:
              "Los medios de pago deben ser: efectivo, debito, credito, transferencia, mercadopago u otro",
          }),
          {
            error:
              "Los medios de pago deben ser: efectivo, debito, credito, transferencia, mercadopago u otro",
          },
        )
        .default([]),
      /** Texto del medio «otro» (por ejemplo «Cuenta DNI»). */
      otroMedioDePago: textoInfo(
        "El otro medio de pago no puede estar vacío",
        80,
        "El otro medio de pago no puede superar los 80 caracteres",
      ).optional(),
      datosUtiles: z
        .array(DatoUtilSchema)
        .max(MAX_DATOS_UTILES, `Se pueden cargar hasta ${MAX_DATOS_UTILES} datos útiles`)
        .default([]),
    },
    { error: errorObjeto },
  )
  .superRefine((i, ctx) => {
    const vistos = new Set<string>();
    i.mediosDePago.forEach((m, k) => {
      if (vistos.has(m)) {
        ctx.addIssue({
          code: "custom",
          path: ["mediosDePago", k],
          message: `El medio de pago «${m}» está repetido`,
        });
      }
      vistos.add(m);
    });
    const hayOtro = vistos.has("otro");
    if (hayOtro && i.otroMedioDePago === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["otroMedioDePago"],
        message: "Si el medio de pago es «otro», indicá cuál en «otroMedioDePago»",
      });
    }
    if (!hayOtro && i.otroMedioDePago !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["otroMedioDePago"],
        message: "«otroMedioDePago» solo se usa si entre los medios de pago está «otro»",
      });
    }
    const preguntas = new Set<string>();
    i.datosUtiles.forEach((d, k) => {
      if (preguntas.has(d.pregunta)) {
        ctx.addIssue({
          code: "custom",
          path: ["datosUtiles", k, "pregunta"],
          message: `La pregunta «${d.pregunta}» está repetida`,
        });
      }
      preguntas.add(d.pregunta);
    });
  });
export type InfoNegocioConfig = z.output<typeof InfoNegocioSchema>;

/** Info sin cargar. */
export function infoVacia(): InfoNegocioConfig {
  return { mediosDePago: [], datosUtiles: [] };
}

/** La info de una config, o vacía si es anterior a la Fase 5. */
export function infoDe(c: { info?: InfoNegocioConfig | undefined }): InfoNegocioConfig {
  return c.info ?? infoVacia();
}

/**
 * Toda la configuración reservable de un negocio, en una forma estable y sin IDs de base
 * (identidad por `clave`) que la IA puede escribir y el comerciante puede revisar.
 * Los mensajes de error están en español: se muestran al comerciante y se devuelven a la IA.
 */
export const ConfigNegocioSchema = z
  .strictObject(
    {
      zonaHoraria: z
        .string({ error: "La zona horaria debe ser un texto" })
        .default(ZONA_HORARIA_POR_DEFECTO)
        .superRefine((v, ctx) => {
          if (!zonaValida(v)) {
            ctx.addIssue({
              code: "custom",
              message: `La zona horaria «${v}» no es válida (usá un nombre IANA, por ejemplo ${ZONA_HORARIA_POR_DEFECTO})`,
            });
          }
        }),
      anticipacion: z.strictObject(
        {
          minMinutos: entero(
            "La anticipación mínima debe ser un número entero de minutos, mayor o igual a 0",
            0,
          ).max(10_080, "La anticipación mínima no puede superar los 10080 minutos (7 días)"),
          maxDias: entero(
            "La anticipación máxima debe ser un número entero de días, mayor o igual a 0",
            0,
          ).max(365, "La anticipación máxima no puede superar los 365 días"),
        },
        { error: errorObjeto },
      ),
      atiendeFeriados: z.boolean({ error: "«atiendeFeriados» debe ser verdadero o falso" }),
      sena: SenaNegocioSchema,
      servicios: z.array(ServicioSchema).max(100, "Se pueden configurar hasta 100 servicios"),
      profesionales: z
        .array(ProfesionalSchema)
        .max(50, "Se pueden configurar hasta 50 profesionales"),
      horarios: HorariosSchema,
      bloqueos: z.array(BloqueoSchema).max(500, "Se pueden configurar hasta 500 bloqueos"),
      info: InfoNegocioSchema.optional(),
    },
    { error: errorObjeto },
  )
  .superRefine((c, ctx) => {
    repetidas(c.servicios, ctx, "servicios", "servicio");
    repetidas(c.profesionales, ctx, "profesionales", "profesional");

    const servicios = new Set(c.servicios.map((s) => s.clave));
    c.profesionales.forEach((p, i) => {
      const vistos = new Set<string>();
      p.servicios.forEach((sc, j) => {
        if (vistos.has(sc)) {
          ctx.addIssue({
            code: "custom",
            path: ["profesionales", i, "servicios", j],
            message: `El profesional «${p.clave}» tiene el servicio «${sc}» repetido`,
          });
        }
        vistos.add(sc);
        if (!servicios.has(sc)) {
          ctx.addIssue({
            code: "custom",
            path: ["profesionales", i, "servicios", j],
            message: `El profesional «${p.clave}» hace el servicio «${sc}», que no existe`,
          });
        }
      });
      if (p.horarios) {
        chequearSuperposiciones(
          p.horarios,
          ctx,
          ["profesionales", i, "horarios"],
          ` de «${p.clave}»`,
        );
      }
    });

    chequearSuperposiciones(c.horarios, ctx, ["horarios"], "");

    const profesionales = new Set(c.profesionales.map((p) => p.clave));
    c.bloqueos.forEach((b, i) => {
      if (b.profesional !== undefined && !profesionales.has(b.profesional)) {
        ctx.addIssue({
          code: "custom",
          path: ["bloqueos", i, "profesional"],
          message: `El bloqueo apunta al profesional «${b.profesional}», que no existe`,
        });
      }
    });
  });

export type ConfigNegocio = z.output<typeof ConfigNegocioSchema>;
export type ConfigNegocioInput = z.input<typeof ConfigNegocioSchema>;

/** Configuración de un negocio nuevo: sin servicios ni profesionales, con los valores por defecto. */
export function configVacia(): ConfigNegocio {
  return {
    zonaHoraria: ZONA_HORARIA_POR_DEFECTO,
    anticipacion: { minMinutos: 60, maxDias: 30 },
    atiendeFeriados: false,
    sena: { tipo: "ninguna", reembolsableHastaHoras: 24 },
    servicios: [],
    profesionales: [],
    horarios: {},
    bloqueos: [],
  };
}
