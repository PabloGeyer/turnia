import {
  COLA_WHATSAPP,
  encolarVerificacionCelular,
  normalizarTelefonoAR,
  type PayloadVerificacionCelular,
} from "@turnia/core";
import {
  AlertasError,
  type AlertasLeidas,
  type CambiosAlertas,
  confirmarCelular,
  estadoConexionWa,
  guardarAlertas,
  leerAlertas,
  type OpcionesVerificacion,
  type PreferenciasAlertas,
  pedirVerificacionCelular,
} from "@turnia/db";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { Ctx, Db } from "../conversaciones/bandeja";

/**
 * Alertas del panel (S6, S7). El negocio y el usuario salen de la SESIÓN. Solo el dueño escribe las
 * preferencias, carga el celular, pide el código y lo confirma: la base lo exige con RLS y con las
 * funciones `alertas_*` (el staff recibe `solo_owner` sin escribir nada). El código de 6 dígitos
 * lo genera el worker y viaja por WhatsApp; acá nunca se muestra, se guarda ni se registra: la web
 * solo pide (el job lleva ids) y compara el HMAC del que tipea el dueño.
 */

export type { PreferenciasAlertas };

export interface VistaAlertas {
  preferencias: PreferenciasAlertas;
  /** Solo el dueño; el staff recibe `null`. */
  celular: string | null;
  celularVerificado: boolean;
  celularVerificadoAt: Date | null;
  /** ¿Está conectado el WhatsApp del negocio? Sin él no sale ninguna alerta. */
  whatsappConectado: boolean;
}

export async function leerAlertasPanel(db: Db, ctx: Ctx): Promise<VistaAlertas> {
  const leidas: AlertasLeidas = await leerAlertas(db, ctx);
  const wa = await estadoConexionWa(db, ctx);
  return {
    preferencias: leidas.preferencias,
    celular: leidas.celular,
    celularVerificado: leidas.celularVerificado,
    celularVerificadoAt: leidas.celularVerificadoAt,
    whatsappConectado: wa.conectado,
  };
}

export type CodigoAlertas =
  | "solo_owner"
  | "datos_invalidos"
  | "celular_invalido"
  | "sin_celular"
  | "ya_verificado"
  | "demasiado_pronto"
  | "limite_diario"
  | "cola_no_disponible"
  | "codigo_incorrecto"
  | "codigo_expirado"
  | "intentos_agotados"
  | "sin_codigo"
  | "codigo_formato"
  | "secreto_faltante"
  | "error";

export type ResultadoAlertas =
  | { ok: true }
  | { ok: false; codigo: CodigoAlertas; intentosRestantes?: number };

function aResultado(error: unknown): ResultadoAlertas {
  if (error instanceof AlertasError) {
    switch (error.codigo) {
      case "solo_owner":
      case "sin_acceso":
        return { ok: false, codigo: "solo_owner" };
      case "datos_invalidos":
      case "sin_celular":
      case "ya_verificado":
      case "demasiado_pronto":
      case "limite_diario":
      case "secreto_faltante":
      case "sin_codigo":
      case "intentos_agotados":
        return { ok: false, codigo: error.codigo };
      case "codigo_expirado":
        return { ok: false, codigo: "codigo_expirado" };
      case "codigo_incorrecto":
        return {
          ok: false,
          codigo: "codigo_incorrecto",
          ...(error.intentosRestantes !== undefined
            ? { intentosRestantes: error.intentosRestantes }
            : {}),
        };
      default:
        return { ok: false, codigo: "error" };
    }
  }
  // Cualquier otra cosa (red, bug): solo el tipo, nunca el mensaje.
  console.error("alertas: error inesperado", error instanceof Error ? error.name : "desconocido");
  return { ok: false, codigo: "error" };
}

// ── Preferencias ────────────────────────────────────────────────────────────

const ENTERO = /^\d{1,2}$/;
function entero(valor: FormDataEntryValue | null, min: number, max: number): number | null {
  if (typeof valor !== "string" || !ENTERO.test(valor)) return null;
  const n = Number(valor);
  return n >= min && n <= max ? n : null;
}

/** Lee el formulario de preferencias: casillas ausentes = apagado; horas 0-23 y día 0-6 enteros. */
export function preferenciasDeFormulario(
  f: FormData,
):
  | { ok: true; cambios: Required<Omit<CambiosAlertas, "celular">> }
  | { ok: false; codigo: "datos_invalidos" } {
  const diarioHora = entero(f.get("resumenDiarioHora"), 0, 23);
  const semanalDia = entero(f.get("resumenSemanalDia"), 0, 6);
  const semanalHora = entero(f.get("resumenSemanalHora"), 0, 23);
  const recordatorioHora = entero(f.get("recordatorioHora"), 0, 23);
  if (
    diarioHora === null ||
    semanalDia === null ||
    semanalHora === null ||
    recordatorioHora === null
  ) {
    return { ok: false, codigo: "datos_invalidos" };
  }
  const marca = (nombre: string) => f.get(nombre) === "on";
  return {
    ok: true,
    cambios: {
      senaRecibida: marca("senaRecibida"),
      turnoCancelado: marca("turnoCancelado"),
      resumenDiario: marca("resumenDiario"),
      resumenDiarioHora: diarioHora,
      resumenSemanal: marca("resumenSemanal"),
      resumenSemanalDia: semanalDia,
      resumenSemanalHora: semanalHora,
      algoAndaMal: marca("algoAndaMal"),
      recordatorioHora,
    },
  };
}

export async function guardarPreferenciasPanel(
  db: Db,
  ctx: Ctx,
  cambios: Omit<CambiosAlertas, "celular">,
): Promise<ResultadoAlertas> {
  try {
    // El celular solo se cambia por `guardarCelularPanel`: acá se descarta aunque llegue.
    const { celular: _ignorado, ...prefs } = cambios as CambiosAlertas;
    await guardarAlertas(db, ctx, prefs);
    return { ok: true };
  } catch (error) {
    return aResultado(error);
  }
}

/** Carga o cambia el celular (número argentino → E.164). Cambiarlo reinicia la verificación (lo hace la base). */
export async function guardarCelularPanel(
  db: Db,
  ctx: Ctx,
  entrada: string,
): Promise<ResultadoAlertas> {
  const n = normalizarTelefonoAR(typeof entrada === "string" ? entrada : "");
  if (!n.ok) return { ok: false, codigo: "celular_invalido" };
  try {
    await guardarAlertas(db, ctx, { celular: n.e164 });
    return { ok: true };
  } catch (error) {
    return aResultado(error);
  }
}

// ── Verificación del celular ────────────────────────────────────────────────

export interface DepsPedirCodigo {
  encolar: (payload: PayloadVerificacionCelular) => Promise<void>;
  opciones?: OpcionesVerificacion;
}

/**
 * Dueño: pide el código. La base registra el pedido (60 s de espera, 5 por día; falla cerrado sin
 * secreto en producción) y se encola el job con SOLO ids. Si la cola falla, el pedido ya quedó
 * registrado: se avisa que reintente (pasado el minuto de espera).
 */
export async function pedirCodigoPanel(
  db: Db,
  ctx: Ctx,
  deps: DepsPedirCodigo,
): Promise<ResultadoAlertas> {
  let pedidoId: string;
  try {
    pedidoId = (await pedirVerificacionCelular(db, ctx, deps.opciones)).pedidoId;
  } catch (error) {
    return aResultado(error);
  }
  try {
    await deps.encolar({ negocioId: ctx.negocioId, pedidoId });
  } catch (error) {
    console.error(
      "alertas: no se pudo encolar la verificación",
      error instanceof Error ? error.name : "desconocido",
    );
    return { ok: false, codigo: "cola_no_disponible" };
  }
  return { ok: true };
}

/** Dueño: confirma el código tipeado (6 dígitos; los espacios se ignoran). Nunca se registra ni se devuelve. */
export async function confirmarCodigoPanel(
  db: Db,
  ctx: Ctx,
  codigo: unknown,
  opciones?: OpcionesVerificacion,
): Promise<ResultadoAlertas> {
  const limpio = typeof codigo === "string" ? codigo.replace(/\s+/g, "") : "";
  if (!/^[0-9]{6}$/.test(limpio)) return { ok: false, codigo: "codigo_formato" };
  try {
    await confirmarCelular(db, ctx, limpio, opciones);
    return { ok: true };
  } catch (error) {
    return aResultado(error);
  }
}

// ── Cola (productor) ────────────────────────────────────────────────────────

type Cola = Parameters<typeof encolarVerificacionCelular>[0];

export function crearEncoladorVerificacion(
  crearCola: () => Cola,
): (payload: PayloadVerificacionCelular) => Promise<void> {
  let cola: Cola | undefined;
  return async (payload) => {
    cola ??= crearCola();
    await encolarVerificacionCelular(cola, payload);
  };
}

function colaDesdeEnv(env: Record<string, string | undefined>): Cola {
  const url = env.REDIS_URL?.trim() || "redis://localhost:6379";
  const conexion = new Redis(url, { maxRetriesPerRequest: 2 });
  // Una caída de Redis no debe tumbar el proceso web; el fallo aparece en el siguiente `add`.
  conexion.on("error", () => {});
  return new Queue(COLA_WHATSAPP, { connection: conexion });
}

/** Encolador conectado a Redis del proceso (`REDIS_URL`, localhost en desarrollo). */
export const encolarVerificacion = crearEncoladorVerificacion(() => colaDesdeEnv(process.env));

// ── Mensajes ────────────────────────────────────────────────────────────────

type Aviso = { tipo: "ok" | "error"; texto: string };
const MENSAJES: Record<string, Aviso> = {
  guardado: { tipo: "ok", texto: "Guardamos tus preferencias de alertas." },
  celular_guardado: {
    tipo: "ok",
    texto: "Guardamos tu celular. Para recibir alertas hay que verificarlo con un código.",
  },
  codigo_enviado: {
    tipo: "ok",
    texto:
      "Te mandamos un código por WhatsApp. Puede tardar un momento; vence en 10 minutos. Escribilo abajo para confirmar.",
  },
  verificado: { tipo: "ok", texto: "Listo: tu celular quedó verificado." },
  solo_owner: { tipo: "error", texto: "Solo el dueño del negocio puede cambiar las alertas." },
  datos_invalidos: {
    tipo: "error",
    texto: "Revisá los datos: las horas van de 0 a 23 y el día de domingo a sábado.",
  },
  celular_invalido: {
    tipo: "error",
    texto: "El celular no es válido. Escribilo con característica, por ejemplo 11 5555-0000.",
  },
  sin_celular: { tipo: "error", texto: "Primero cargá tu celular." },
  ya_verificado: { tipo: "error", texto: "Tu celular ya está verificado." },
  demasiado_pronto: {
    tipo: "error",
    texto: "Ya te mandamos un código hace un momento. Esperá un minuto para pedir otro.",
  },
  limite_diario: {
    tipo: "error",
    texto: "Pediste muchos códigos hoy. Probá de nuevo mañana.",
  },
  cola_no_disponible: {
    tipo: "error",
    texto:
      "No pudimos enviar el código por un problema temporal. Esperá un minuto y probá de nuevo.",
  },
  codigo_incorrecto: {
    tipo: "error",
    texto: "El código no es correcto. Revisalo y probá de nuevo.",
  },
  codigo_expirado: { tipo: "error", texto: "El código venció. Pedí uno nuevo." },
  intentos_agotados: {
    tipo: "error",
    texto: "Gastaste los intentos de este código. Pedí uno nuevo.",
  },
  sin_codigo: { tipo: "error", texto: "No hay un código pendiente. Pedí uno nuevo." },
  codigo_formato: { tipo: "error", texto: "El código tiene 6 dígitos." },
  secreto_faltante: {
    tipo: "error",
    texto:
      "El envío de códigos no está configurado en el servidor. Avisale a quien administra Turnia.",
  },
  error: { tipo: "error", texto: "No pudimos completar la operación. Probá de nuevo." },
};

/** Mensaje en español de un código (lo desconocido da `null`). `intentos`: los que quedan con un código incorrecto. */
export function mensajeAlertas(codigo: string | undefined, intentos?: number): Aviso | null {
  if (codigo === undefined || !Object.hasOwn(MENSAJES, codigo)) return null;
  const m = MENSAJES[codigo] as Aviso;
  if (codigo === "codigo_incorrecto" && intentos !== undefined && Number.isInteger(intentos)) {
    const n = Math.min(Math.max(intentos, 0), 5);
    return {
      tipo: "error",
      texto:
        n > 0
          ? `El código no es correcto. Te quedan ${n} intentos.`
          : "El código no es correcto. Pedí uno nuevo.",
    };
  }
  return m;
}
