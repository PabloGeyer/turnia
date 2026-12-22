import { createHmac, randomInt } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { aFecha, validarTelefonoE164 } from "./clientes.js";
import { sqlstateDe, type TenantContext } from "./reservas.js";
import type * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

/*
 * Fase 6 · T2: alertas por WhatsApp al celular del dueño (S3, S6, S7), registro de lo ya enviado (una sola vez) y la
 * confirmación del recordatorio (S8). Ver drizzle/0019_panel_alertas.sql para RLS, grants y funciones.
 *
 * Verificación del celular (S6): la web SOLO pide (`pedirVerificacionCelular`, owner: pedido + 60 s de espera + 5 por 24 h; no hay
 * código) y encola un job con ids (`@turnia/core`: `PayloadVerificacionCelular`). El worker (`generarVerificacionCelular`) genera
 * el código con un CSPRNG, guarda solo su HMAC-SHA256 (secreto del servidor `ALERTAS_CODIGO_SECRET`, que no llega a la base) y lo
 * manda por el WhatsApp del negocio. `confirmarCelular` (owner) recibe el código, lo hashea con el mismo secreto y la base compara
 * sin cortocircuito, cuenta los intentos (máximo 5) y usa su reloj para el vencimiento (10 min). El owner nunca elige ni lee el hash.
 */

export const VERIFICACION_TTL_MS = 10 * 60_000;
export const VERIFICACION_INTENTOS_MAXIMO = 5;
export const VERIFICACION_ESPERA_MS = 60_000;
/** Pedidos de verificación por negocio en una ventana de 24 h. */
export const VERIFICACION_PEDIDOS_DIARIOS_MAXIMO = 5;
/** Zona del negocio cuando todavía no tiene `config_turnos` (el default de la columna). */
export const ZONA_HORARIA_POR_DEFECTO = "America/Argentina/Buenos_Aires";

export type AlertasCodigo =
  | "datos_invalidos"
  /** Solo un owner del negocio activo guarda las alertas o verifica el celular. */
  | "solo_owner"
  | "sin_acceso"
  /** El negocio no cargó su celular todavía. */
  | "sin_celular"
  | "ya_verificado"
  /** Se pidió un código hace menos de 60 s. */
  | "demasiado_pronto"
  /** Ya se pidieron 5 códigos en las últimas 24 h. */
  | "limite_diario"
  /** Falta (o es demasiado corto) `ALERTAS_CODIGO_SECRET` en producción. */
  | "secreto_faltante"
  | "sin_codigo"
  | "codigo_expirado"
  | "codigo_incorrecto"
  | "intentos_agotados"
  | "error_base";

export class AlertasError extends Error {
  constructor(
    readonly codigo: AlertasCodigo,
    message: string,
    /** Solo en `codigo_incorrecto`: cuántos intentos quedan para este código. */
    readonly intentosRestantes?: number,
  ) {
    super(message);
    this.name = "AlertasError";
  }
}

function traducir(error: unknown): unknown {
  if (error instanceof AlertasError) return error;
  const code = sqlstateDe(error);
  if (code === "42501") {
    return new AlertasError("solo_owner", "Solo un owner del negocio puede cambiar las alertas.");
  }
  const message = error instanceof Error ? error.message : "";
  if ((code !== undefined && /^[0-9A-Z]{5}$/.test(code)) || message.startsWith("Failed query")) {
    return new AlertasError("error_base", "No pudimos guardar las alertas. Probá de nuevo.");
  }
  return error;
}

// ---------------------------------------------------------------------------
// Preferencias
// ---------------------------------------------------------------------------

export interface PreferenciasAlertas {
  /** En el momento: llegó una seña. */
  senaRecibida: boolean;
  /** En el momento: se canceló un turno. */
  turnoCancelado: boolean;
  resumenDiario: boolean;
  /** Hora local del negocio (0-23). */
  resumenDiarioHora: number;
  resumenSemanal: boolean;
  /** 0 = domingo … 6 = sábado. */
  resumenSemanalDia: number;
  resumenSemanalHora: number;
  /** WhatsApp o Mercado Pago desconectado, reembolso que no se pudo hacer. */
  algoAndaMal: boolean;
  /** Hora local a la que sale el recordatorio del día anterior (10 por defecto). */
  recordatorioHora: number;
}

export interface CambiosAlertas extends Partial<PreferenciasAlertas> {
  /** Celular del dueño (se normaliza a E.164) o `null` para quitarlo. Cambiarlo reinicia la verificación. */
  celular?: string | null;
}

export interface AlertasLeidas {
  preferencias: PreferenciasAlertas;
  /** Solo para owners; el staff recibe `null`. */
  celular: string | null;
  /** Solo para owners; el staff recibe `null` (ve únicamente `celularVerificado`). */
  celularVerificadoAt: Date | null;
  celularVerificado: boolean;
}

const BOOLEANOS = [
  "senaRecibida",
  "turnoCancelado",
  "resumenDiario",
  "resumenSemanal",
  "algoAndaMal",
] as const;
const ENTEROS: { campo: keyof PreferenciasAlertas; min: number; max: number }[] = [
  { campo: "resumenDiarioHora", min: 0, max: 23 },
  { campo: "resumenSemanalDia", min: 0, max: 6 },
  { campo: "resumenSemanalHora", min: 0, max: 23 },
  { campo: "recordatorioHora", min: 0, max: 23 },
];
const COLUMNA: Record<keyof PreferenciasAlertas, string> = {
  senaRecibida: "sena_recibida",
  turnoCancelado: "turno_cancelado",
  resumenDiario: "resumen_diario",
  resumenDiarioHora: "resumen_diario_hora",
  resumenSemanal: "resumen_semanal",
  resumenSemanalDia: "resumen_semanal_dia",
  resumenSemanalHora: "resumen_semanal_hora",
  algoAndaMal: "algo_anda_mal",
  recordatorioHora: "recordatorio_hora",
};

function datosInvalidos(mensaje: string): AlertasError {
  return new AlertasError("datos_invalidos", mensaje);
}

function validarCambios(cambios: CambiosAlertas): {
  prefs: Partial<PreferenciasAlertas>;
  celular?: string | null;
} {
  if (cambios === null || typeof cambios !== "object") throw datosInvalidos("Cambios inválidos");
  const prefs: Partial<PreferenciasAlertas> = {};
  for (const campo of BOOLEANOS) {
    const v = cambios[campo];
    if (v === undefined) continue;
    if (typeof v !== "boolean") throw datosInvalidos(`${campo} debe ser verdadero o falso`);
    prefs[campo] = v;
  }
  for (const { campo, min, max } of ENTEROS) {
    const v = cambios[campo];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      throw datosInvalidos(`${campo} debe ser un entero entre ${min} y ${max}`);
    }
    (prefs as Record<string, number | boolean>)[campo] = v;
  }
  let celular: string | null | undefined;
  if (cambios.celular !== undefined) {
    if (cambios.celular === null) {
      celular = null;
    } else {
      celular = validarTelefonoE164(cambios.celular);
      if (celular === null) {
        throw datosInvalidos(
          "El celular debe estar en formato internacional E.164 (por ejemplo +5491155550000)",
        );
      }
    }
  }
  return { prefs, ...(celular !== undefined ? { celular } : {}) };
}

type FilaPreferencias = {
  sena_recibida: boolean;
  turno_cancelado: boolean;
  resumen_diario: boolean;
  resumen_diario_hora: number;
  resumen_semanal: boolean;
  resumen_semanal_dia: number;
  resumen_semanal_hora: number;
  algo_anda_mal: boolean;
  recordatorio_hora: number;
};

function preferenciasDe(f: FilaPreferencias): PreferenciasAlertas {
  return {
    senaRecibida: f.sena_recibida,
    turnoCancelado: f.turno_cancelado,
    resumenDiario: f.resumen_diario,
    resumenDiarioHora: Number(f.resumen_diario_hora),
    resumenSemanal: f.resumen_semanal,
    resumenSemanalDia: Number(f.resumen_semanal_dia),
    resumenSemanalHora: Number(f.resumen_semanal_hora),
    algoAndaMal: f.algo_anda_mal,
    recordatorioHora: Number(f.recordatorio_hora),
  };
}

async function leerEnTx(tx: Db): Promise<AlertasLeidas> {
  const prefs = await tx.execute<FilaPreferencias & { celular_verificado: boolean }>(
    sql`select * from public.alertas_preferencias()`,
  );
  const fila = prefs.rows[0];
  if (!fila) throw new AlertasError("sin_acceso", "No tenés acceso a este negocio.");
  // Solo los owners ven la fila (RLS): para el staff esta consulta no devuelve nada.
  const propio = await tx.execute<{
    celular_dueno: string | null;
    celular_verificado_at: Date | string | null;
  }>(sql`select celular_dueno, celular_verificado_at from alertas_negocio`);
  const p = propio.rows[0];
  return {
    preferencias: preferenciasDe(fila),
    celular: p?.celular_dueno ?? null,
    celularVerificadoAt: aFecha(p?.celular_verificado_at),
    celularVerificado: fila.celular_verificado,
  };
}

/** Preferencias del negocio activo para cualquier miembro (valores por defecto si nunca se guardaron). El celular, solo al owner. */
export async function leerAlertas(db: Db, ctx: TenantContext): Promise<AlertasLeidas> {
  try {
    return await withTenant(db, ctx, leerEnTx);
  } catch (error) {
    throw traducir(error);
  }
}

/**
 * Guarda preferencias y/o celular (solo los campos que vienen). Solo owners (`solo_owner` para el staff, sin escribir nada).
 * Cambiar el celular reinicia la verificación y el código en curso (lo hace un trigger de la base); guardar el mismo número no.
 */
export async function guardarAlertas(
  db: Db,
  ctx: TenantContext,
  cambios: CambiosAlertas,
): Promise<AlertasLeidas> {
  const v = validarCambios(cambios);
  try {
    return await withTenant(db, ctx, async (tx) => {
      // La fila nace con los valores por defecto; el WITH CHECK de la política rechaza (42501) a quien no es owner.
      await tx.execute(
        sql`insert into alertas_negocio (negocio_id) values (${ctx.negocioId}) on conflict (negocio_id) do nothing`,
      );
      const sets: SQL[] = [];
      for (const [campo, valor] of Object.entries(v.prefs)) {
        sets.push(sql`${sql.raw(COLUMNA[campo as keyof PreferenciasAlertas])} = ${valor}`);
      }
      if (v.celular !== undefined) sets.push(sql`celular_dueno = ${v.celular}`);
      if (sets.length > 0) {
        sets.push(sql`actualizado_at = now()`);
        const r = await tx.execute(
          sql`update alertas_negocio set ${sql.join(sets, sql`, `)} where negocio_id = ${ctx.negocioId} returning 1`,
        );
        if (r.rows.length === 0)
          throw new AlertasError(
            "solo_owner",
            "Solo un owner del negocio puede cambiar las alertas.",
          );
      }
      return leerEnTx(tx);
    });
  } catch (error) {
    throw traducir(error);
  }
}

// ---------------------------------------------------------------------------
// Verificación del celular
// ---------------------------------------------------------------------------

export interface OpcionesVerificacion {
  /**
   * Secreto del servidor del HMAC del código. Si no viene se lee de `ALERTAS_CODIGO_SECRET`. El MISMO valor en la web (confirma) y
   * el worker (genera). Es obligatorio (mínimo 16 caracteres) y su falta es `secreto_faltante`, salvo con `NODE_ENV` explícitamente `development` o
   * `test`, donde se usa un secreto fijo de desarrollo. Nunca llega a la base.
   */
  secreto?: string;
}

/** Variable de entorno con el secreto del HMAC del código de verificación. */
export const CODIGO_SECRETO_ENV = "ALERTAS_CODIGO_SECRET";
const SECRETO_DESARROLLO = "turnia-dev-alertas-codigo-secret-no-usar-en-produccion";
const SECRETO_LARGO_MINIMO = 16;

/** Resuelve el secreto del HMAC; en producción falla cerrado (sin secreto o demasiado corto) en vez de usar un valor por defecto. */
export function resolverSecretoCodigo(
  opciones?: OpcionesVerificacion,
  env: Record<string, string | undefined> = process.env,
): string {
  const dado = opciones?.secreto;
  const secreto = dado !== undefined && dado !== "" ? dado : env[CODIGO_SECRETO_ENV];
  // El secreto fijo de desarrollo solo rige con NODE_ENV explícitamente "development" o "test": sin definir, "staging", etc. fallan cerrado.
  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") {
    return secreto !== undefined && secreto !== "" ? secreto : SECRETO_DESARROLLO;
  }
  if (secreto === undefined || secreto.length < SECRETO_LARGO_MINIMO) {
    throw new AlertasError(
      "secreto_faltante",
      `${CODIGO_SECRETO_ENV} es obligatorio (mínimo ${SECRETO_LARGO_MINIMO} caracteres) salvo con NODE_ENV=development o test.`,
    );
  }
  return secreto;
}

/**
 * HMAC-SHA256 hex del código, atado al negocio y al celular. Lo calculan la web (al confirmar) y el worker (al generar); la base
 * solo guarda y compara el hash.
 */
export function hashDeCodigoVerificacion(
  negocioId: string,
  celular: string,
  codigo: string,
  opciones?: OpcionesVerificacion,
): string {
  return createHmac("sha256", resolverSecretoCodigo(opciones))
    .update(`${negocioId}:${celular}:${codigo}`)
    .digest("hex");
}

export interface VerificacionPedida {
  /** Id del pedido: va en el job (`@turnia/core`, `PayloadVerificacionCelular`). El código NO existe todavía. */
  pedidoId: string;
  pedidoAt: Date;
}

/** Bloquea la fila del negocio (si es del owner) y devuelve su celular; `undefined` si no hay fila visible. */
async function celularBloqueado(tx: Db, ctx: TenantContext): Promise<string | null | undefined> {
  const r = await tx.execute<{ celular_dueno: string | null }>(
    sql`select celular_dueno from alertas_negocio where negocio_id = ${ctx.negocioId} for update`,
  );
  if (r.rows[0]) return r.rows[0].celular_dueno;
  const owner = await tx.execute<{ es: boolean }>(
    sql`select public.es_owner(${ctx.negocioId}::uuid) as es`,
  );
  if (owner.rows[0]?.es !== true) {
    throw new AlertasError("solo_owner", "Solo un owner del negocio puede verificar el celular.");
  }
  return undefined;
}

/**
 * Owner: pide verificar el celular cargado. SOLO registra el pedido (la base aplica 60 s entre pedidos y un máximo de
 * `VERIFICACION_PEDIDOS_DIARIOS_MAXIMO` por 24 h, con su reloj); no hay código todavía ni el owner lo elige. Un pedido nuevo
 * invalida el código anterior. Devuelve el id del pedido para encolar `enviar-codigo-verificacion-celular` (ids solamente); el
 * worker genera y manda el código (`generarVerificacionCelular`).
 */
export async function pedirVerificacionCelular(
  db: Db,
  ctx: TenantContext,
  opciones?: OpcionesVerificacion,
): Promise<VerificacionPedida> {
  resolverSecretoCodigo(opciones); // falla cerrado antes de gastar un pedido del tope diario
  try {
    const r = await withTenant(db, ctx, async (tx) => {
      const celular = await celularBloqueado(tx, ctx);
      if (celular === undefined || celular === null) return { resultado: "sin_celular" };
      const f = await tx.execute<{
        resultado: string;
        pedido_id: string | null;
        pedido_at: Date | string | null;
      }>(sql`select * from public.alertas_pedir_verificacion()`);
      const fila = f.rows[0];
      if (!fila) throw new Error("alertas_pedir_verificacion no devolvió resultado");
      return {
        resultado: fila.resultado,
        pedidoId: fila.pedido_id,
        pedidoAt: aFecha(fila.pedido_at),
      };
    });
    switch (r.resultado) {
      case "ok": {
        const { pedidoId, pedidoAt } = r as { pedidoId: string | null; pedidoAt: Date | null };
        if (pedidoId === null || pedidoAt === null) throw new Error("respuesta incompleta");
        return { pedidoId, pedidoAt };
      }
      case "sin_celular":
        throw new AlertasError("sin_celular", "Primero cargá tu celular.");
      case "ya_verificado":
        throw new AlertasError("ya_verificado", "Tu celular ya está verificado.");
      case "demasiado_pronto":
        throw new AlertasError(
          "demasiado_pronto",
          "Ya te mandamos un código hace un momento. Esperá un minuto para pedir otro.",
        );
      case "limite_diario":
        throw new AlertasError(
          "limite_diario",
          "Pediste muchos códigos hoy. Probá de nuevo mañana.",
        );
      default:
        throw new Error(`resultado inesperado: ${r.resultado}`);
    }
  } catch (error) {
    throw traducir(error);
  }
}

export type VerificacionGenerada =
  | {
      resultado: "ok";
      /** Código de 6 dígitos (CSPRNG): va por WhatsApp al celular; no se guarda ni se loguea. */
      codigo: string;
      /** Destino del mensaje (E.164). */
      celular: string;
      expiraAt: Date;
      /** Clave para `reclamarNotificacion` con tipo `verificacion` (un envío por pedido). */
      claveEnvio: string;
    }
  /** El pedido ya no rige: hay otro más nuevo, cambió el celular, ya se verificó o pasaron 10 minutos. No se manda nada. */
  | { resultado: "no_vigente" }
  /** Ya se generó el código de este pedido (reintento del job): no se genera otro. */
  | { resultado: "ya_generado" };

/**
 * Worker (`turnia_worker`): genera el código de 6 dígitos con un CSPRNG para el pedido `pedidoId`, guarda solo su HMAC-SHA256
 * (la base no ve el código ni el secreto) y lo devuelve junto al celular para que el job lo mande por el WhatsApp del negocio. Una
 * sola vez por pedido y solo si sigue vigente. El job debe llamar `reclamarNotificacion({ tipo: "verificacion", clave:
 * claveEnvio })` y enviar solo si `nuevo`. Sin secreto en producción lanza `secreto_faltante` sin tocar la base.
 */
export async function generarVerificacionCelular(
  db: Db,
  input: { negocioId: string; pedidoId: string },
  opciones?: OpcionesVerificacion,
): Promise<VerificacionGenerada> {
  assertUuid(input?.negocioId, "negocioId");
  assertUuid(input.pedidoId, "pedidoId");
  resolverSecretoCodigo(opciones);
  try {
    const actual = await leerAlertasDelNegocio(db, input.negocioId);
    if (!actual || actual.celular === null || actual.celularVerificado) {
      return { resultado: "no_vigente" };
    }
    const codigo = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const hash = hashDeCodigoVerificacion(input.negocioId, actual.celular, codigo, opciones);
    const r = await db.execute<{ resultado: string; expira_at: Date | string | null }>(
      sql`select * from public.alertas_generar_verificacion(${input.negocioId}::uuid, ${input.pedidoId}::uuid, ${actual.celular}, ${hash})`,
    );
    const fila = r.rows[0];
    if (!fila) throw new Error("alertas_generar_verificacion no devolvió resultado");
    if (fila.resultado === "no_vigente" || fila.resultado === "ya_generado") {
      return { resultado: fila.resultado };
    }
    const expiraAt = aFecha(fila.expira_at);
    if (fila.resultado !== "ok" || expiraAt === null) {
      throw new Error(`resultado inesperado: ${fila.resultado}`);
    }
    return {
      resultado: "ok",
      codigo,
      celular: actual.celular,
      expiraAt,
      claveEnvio: input.pedidoId,
    };
  } catch (error) {
    throw traducir(error);
  }
}

/**
 * Owner: confirma el código recibido. Cada intento se cuenta (máximo 5 por código); vencido o agotado hay que pedir otro. Devuelve
 * cuándo quedó verificado. Un código con formato inválido se rechaza sin gastar un intento.
 */
export async function confirmarCelular(
  db: Db,
  ctx: TenantContext,
  codigo: string,
  opciones?: OpcionesVerificacion,
): Promise<{ celularVerificadoAt: Date }> {
  if (typeof codigo !== "string" || !/^[0-9]{6}$/.test(codigo)) {
    throw datosInvalidos("El código tiene 6 dígitos");
  }
  resolverSecretoCodigo(opciones); // falla cerrado antes de gastar un intento
  try {
    const r = await withTenant(db, ctx, async (tx) => {
      const celular = await celularBloqueado(tx, ctx);
      const hash = hashDeCodigoVerificacion(ctx.negocioId, celular ?? "", codigo, opciones);
      const f = await tx.execute<{ resultado: string; intentos_restantes: number }>(
        sql`select * from public.alertas_confirmar_verificacion(${hash})`,
      );
      const fila = f.rows[0];
      if (!fila) throw new Error("alertas_confirmar_verificacion no devolvió resultado");
      const verificado =
        fila.resultado === "ok"
          ? await tx.execute<{ celular_verificado_at: Date | string }>(
              sql`select celular_verificado_at from alertas_negocio where negocio_id = ${ctx.negocioId}`,
            )
          : null;
      return {
        resultado: fila.resultado,
        restantes: Number(fila.intentos_restantes),
        at: aFecha(verificado?.rows[0]?.celular_verificado_at),
      };
    });
    // El conteo del intento ya está confirmado (commit): lanzar acá no lo deshace.
    switch (r.resultado) {
      case "ok":
        if (r.at === null) throw new Error("verificación sin fecha");
        return { celularVerificadoAt: r.at };
      case "incorrecto":
        throw new AlertasError(
          "codigo_incorrecto",
          r.restantes > 0
            ? `El código no es correcto. Te quedan ${r.restantes} intentos.`
            : "El código no es correcto. Pedí uno nuevo.",
          r.restantes,
        );
      case "expirado":
        throw new AlertasError("codigo_expirado", "El código venció. Pedí uno nuevo.");
      case "intentos_agotados":
        throw new AlertasError(
          "intentos_agotados",
          "Gastaste los intentos de este código. Pedí uno nuevo.",
        );
      case "sin_codigo":
        throw new AlertasError("sin_codigo", "No hay un código pendiente. Pedí uno nuevo.");
      default:
        throw new Error(`resultado inesperado: ${r.resultado}`);
    }
  } catch (error) {
    throw traducir(error);
  }
}

// ---------------------------------------------------------------------------
// Worker: lecturas para los jobs de alertas
// ---------------------------------------------------------------------------

export interface AlertasDelNegocio {
  negocioId: string;
  preferencias: PreferenciasAlertas;
  /** Destino de las alertas (E.164); solo se le escribe si `celularVerificado`. */
  celular: string | null;
  celularVerificado: boolean;
  /** Zona del negocio para las horas locales (`ZONA_HORARIA_POR_DEFECTO` si no tiene configuración). */
  zonaHoraria: string;
}

type FilaAlertasWorker = Partial<FilaPreferencias> & {
  negocio_id: string;
  celular_dueno: string | null;
  celular_verificado_at: Date | string | null;
  zona_horaria: string | null;
};

const DEFECTOS: FilaPreferencias = {
  sena_recibida: true,
  turno_cancelado: true,
  resumen_diario: true,
  resumen_diario_hora: 8,
  resumen_semanal: false,
  resumen_semanal_dia: 1,
  resumen_semanal_hora: 9,
  algo_anda_mal: true,
  recordatorio_hora: 10,
};

function delWorker(f: FilaAlertasWorker): AlertasDelNegocio {
  const prefs = preferenciasDe({
    ...DEFECTOS,
    ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== null && v !== undefined)),
  } as FilaPreferencias);
  return {
    negocioId: f.negocio_id,
    preferencias: prefs,
    celular: f.celular_dueno,
    celularVerificado: f.celular_verificado_at !== null && f.celular_dueno !== null,
    zonaHoraria: f.zona_horaria ?? ZONA_HORARIA_POR_DEFECTO,
  };
}

const COLUMNAS_WORKER = sql`n.id as negocio_id, a.sena_recibida, a.turno_cancelado, a.resumen_diario, a.resumen_diario_hora,
       a.resumen_semanal, a.resumen_semanal_dia, a.resumen_semanal_hora, a.algo_anda_mal, a.recordatorio_hora,
       a.celular_dueno, a.celular_verificado_at, c.zona_horaria`;

/** Worker: preferencias, celular y zona del negocio; `null` si el negocio no existe. Nunca el código de verificación. */
export async function leerAlertasDelNegocio(
  db: Db,
  negocioId: string,
): Promise<AlertasDelNegocio | null> {
  assertUuid(negocioId, "negocioId");
  const r = await db.execute<FilaAlertasWorker>(sql`
    select ${COLUMNAS_WORKER}
    from negocio n
    left join alertas_negocio a on a.negocio_id = n.id
    left join config_turnos c on c.negocio_id = n.id
    where n.id = ${negocioId}`);
  const f = r.rows[0];
  return f ? delWorker(f) : null;
}

/**
 * Worker: negocios con celular VERIFICADO y algún resumen (diario o semanal) activo, ordenados por id, `limite` por página
 * (`despuesDe` = último `negocioId` de la página anterior). El job decide con `zonaHoraria` si ya es la hora de cada uno.
 */
export async function listarNegociosParaResumenes(
  db: Db,
  input: { limite: number; despuesDe?: string },
): Promise<AlertasDelNegocio[]> {
  const limite = input?.limite;
  if (typeof limite !== "number" || !Number.isInteger(limite) || limite < 1 || limite > 1000) {
    throw datosInvalidos("limite debe ser un entero entre 1 y 1000");
  }
  const despuesDe = input.despuesDe === undefined ? null : assertUuid(input.despuesDe, "despuesDe");
  const r = await db.execute<FilaAlertasWorker>(sql`
    select ${COLUMNAS_WORKER}
    from alertas_negocio a
    join negocio n on n.id = a.negocio_id
    left join config_turnos c on c.negocio_id = n.id
    where a.celular_verificado_at is not null and a.celular_dueno is not null
      and (a.resumen_diario or a.resumen_semanal)
      and (${despuesDe}::uuid is null or n.id > ${despuesDe}::uuid)
    order by n.id
    limit ${limite}`);
  return r.rows.map(delWorker);
}

// ---------------------------------------------------------------------------
// Worker: notificaciones enviadas (una sola vez)
// ---------------------------------------------------------------------------

export type TipoNotificacion =
  | "recordatorio"
  | "sena_recibida"
  | "turno_cancelado"
  | "resumen_diario"
  | "resumen_semanal"
  | "algo_anda_mal"
  | "verificacion";

const TIPOS_NOTIFICACION: readonly string[] = [
  "recordatorio",
  "sena_recibida",
  "turno_cancelado",
  "resumen_diario",
  "resumen_semanal",
  "algo_anda_mal",
  "verificacion",
];

export interface ClaveNotificacion {
  negocioId: string;
  tipo: TipoNotificacion;
  /** Qué se avisó: id del turno (recordatorio), fecha local `AAAA-MM-DD` (resúmenes), id del pago, `claveEnvio` (verificación)… */
  clave: string;
}

function validarAhora(valor: unknown): Date {
  if (!(valor instanceof Date) || Number.isNaN(valor.getTime())) {
    throw datosInvalidos("ahora debe ser un instante válido");
  }
  return valor;
}

function validarClaveNotificacion(input: ClaveNotificacion): ClaveNotificacion {
  assertUuid(input?.negocioId, "negocioId");
  if (typeof input.tipo !== "string" || !TIPOS_NOTIFICACION.includes(input.tipo)) {
    throw datosInvalidos(`tipo debe ser uno de: ${TIPOS_NOTIFICACION.join(", ")}`);
  }
  if (typeof input.clave !== "string" || input.clave.length < 1 || input.clave.length > 200) {
    throw datosInvalidos("clave debe tener entre 1 y 200 caracteres");
  }
  return input;
}

/**
 * Worker: reclama el envío de (negocio, tipo, clave). Devuelve `{ nuevo: true }` a UNA sola llamada, aunque haya cientos en paralelo
 * (`UNIQUE` + `ON CONFLICT DO NOTHING`); las demás reciben `{ nuevo: false }` y no deben enviar. Es "como máximo una vez": reclamar
 * ANTES de enviar. La fila no se puede borrar ni editar (el worker solo inserta).
 */
export async function reclamarNotificacion(
  db: Db,
  input: ClaveNotificacion & { ahora: Date },
): Promise<{ nuevo: boolean }> {
  const v = validarClaveNotificacion(input);
  const ahora = validarAhora(input.ahora);
  try {
    const r = await db.execute(sql`
      insert into notificacion_enviada (negocio_id, tipo, clave, enviado_at)
      values (${v.negocioId}, ${v.tipo}, ${v.clave}, ${ahora})
      on conflict (negocio_id, tipo, clave) do nothing
      returning 1`);
    return { nuevo: r.rows.length === 1 };
  } catch (error) {
    throw traducir(error);
  }
}

/** Worker: si esa notificación ya se reclamó (para decidir sin escribir). */
export async function notificacionEnviada(db: Db, input: ClaveNotificacion): Promise<boolean> {
  const v = validarClaveNotificacion(input);
  const r = await db.execute(sql`
    select 1 from notificacion_enviada
    where negocio_id = ${v.negocioId} and tipo = ${v.tipo} and clave = ${v.clave}`);
  return r.rows.length === 1;
}

// ---------------------------------------------------------------------------
// Worker: respuesta "Confirmo" al recordatorio
// ---------------------------------------------------------------------------

export type ResultadoConfirmacionRecordatorio =
  | { resultado: "confirmado" }
  | { resultado: "ya_confirmado" }
  | { resultado: "turno_no_reservado" }
  /** `ahora >= inicio`: ya no tiene sentido confirmar la asistencia (lo marca el negocio con "¿Vino?"). */
  | { resultado: "turno_ya_empezo" }
  | { resultado: "turno_no_encontrado" };

/**
 * Worker: el cliente tocó "Confirmo" en el recordatorio. Exige el `clienteId` de la conversación (el turno tiene que ser suyo: el
 * botón trae el id del turno, que no es una credencial) y que el turno siga `reservado` y no haya empezado (`ahora < inicio`, si no `turno_ya_empezo`). Idempotente. No cambia el estado del turno
 * (no existe un estado "confirmado": la confirmación es un dato aparte que ve el panel). Cancelar es `cancelarTurno` con
 * `quienCancela: "cliente"` como el Bot.
 */
export async function registrarConfirmacionRecordatorio(
  db: Db,
  input: { turnoId: string; clienteId: string; ahora: Date },
): Promise<ResultadoConfirmacionRecordatorio> {
  assertUuid(input?.turnoId, "turnoId");
  assertUuid(input.clienteId, "clienteId");
  const ahora = validarAhora(input.ahora);
  try {
    return await db.transaction(async (tx) => {
      // Primero el turno (el mismo orden de locks que cancelar/vencer): no se confirma un turno que se está cancelando.
      const t = await tx.execute<{
        negocio_id: string;
        estado: string;
        cliente_id: string | null;
        inicio: Date | string;
      }>(
        sql`select negocio_id, estado, cliente_id, inicio from turno where id = ${input.turnoId} for update`,
      );
      const turno = t.rows[0];
      if (!turno || turno.cliente_id !== input.clienteId)
        return { resultado: "turno_no_encontrado" };
      if (turno.estado !== "reservado") return { resultado: "turno_no_reservado" };
      if (ahora.getTime() >= (aFecha(turno.inicio) as Date).getTime())
        return { resultado: "turno_ya_empezo" };
      const r = await tx.execute(sql`
        insert into confirmacion_turno (turno_id, negocio_id, confirmado_at)
        values (${input.turnoId}, ${turno.negocio_id}, ${ahora})
        on conflict (turno_id) do nothing
        returning 1`);
      return { resultado: r.rows.length === 1 ? "confirmado" : "ya_confirmado" };
    });
  } catch (error) {
    throw traducir(error);
  }
}
