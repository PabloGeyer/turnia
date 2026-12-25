import { claveDesdeEnv } from "../pagos/cifrado.js";

/**
 * Validación del entorno de producción al arrancar (web y worker). Con `NODE_ENV=production` revisa TODAS las
 * variables obligatorias del servicio y, si algo falta o está mal formado, falla de una vez con UN mensaje que
 * lista los nombres. Nunca imprime valores (ni parciales): son secretos.
 *
 * La lista es la de `docs/DEPLOY.md` (un test verifica que cada nombre esté documentado) y refleja lo que cada app
 * exige hoy: las variables "opcionales" dejan el módulo en modo simulado o sin configurar (Mercado Pago, IA, Google).
 */

export type ServicioEntorno = "web" | "worker";
type Env = Record<string, string | undefined>;

export interface VariableInvalida {
  nombre: string;
  motivo: string;
}

export interface ResultadoEntorno {
  faltantes: string[];
  invalidas: VariableInvalida[];
}

export class EntornoInvalidoError extends Error {
  override readonly name = "EntornoInvalidoError";
  constructor(
    readonly servicio: ServicioEntorno,
    readonly resultado: ResultadoEntorno,
  ) {
    const lineas = [
      `Configuración de producción incompleta para ${servicio} (ver docs/DEPLOY.md).`,
    ];
    if (resultado.faltantes.length > 0) lineas.push(`Faltan: ${resultado.faltantes.join(", ")}`);
    if (resultado.invalidas.length > 0) {
      lineas.push(
        `Inválidas: ${resultado.invalidas.map((i) => `${i.nombre} (${i.motivo})`).join("; ")}`,
      );
    }
    super(lineas.join("\n"));
  }
}

type Validador = (valor: string, env: Env) => string | undefined;

const urlCon =
  (protocolos: string[], descripcion: string): Validador =>
  (valor) => {
    try {
      return protocolos.includes(new URL(valor).protocol) ? undefined : descripcion;
    } catch {
      return descripcion;
    }
  };

const urlPostgres = urlCon(["postgres:", "postgresql:"], "debe ser una URL postgres://");
const urlRedis = urlCon(["redis:", "rediss:"], "debe ser una URL redis:// o rediss://");
const urlHttps = urlCon(["https:"], "debe ser una URL https://");

const largoMinimo =
  (n: number): Validador =>
  (valor) =>
    valor.length >= n ? undefined : `debe tener al menos ${n} caracteres`;

const clave32: Validador = (valor) => {
  try {
    claveDesdeEnv(valor);
    return undefined;
  } catch {
    return "debe ser una clave de 32 bytes en base64 (`openssl rand -base64 32`)";
  }
};

const nombreDeHeader: Validador = (valor) =>
  /^[A-Za-z0-9-]{1,64}$/.test(valor)
    ? undefined
    : "debe ser un nombre de header HTTP (p. ej. x-real-ip)";

const urlWebhookMp: Validador = (valor) =>
  urlHttps(valor, {}) ??
  (new URL(valor).pathname.endsWith("/webhooks/mercadopago")
    ? undefined
    : "debe terminar en /webhooks/mercadopago");

const distintaDe =
  (otra: string): Validador =>
  (valor, env) =>
    env[otra]?.trim() === valor ? `debe ser distinta de ${otra}` : undefined;

interface Regla {
  nombre: string;
  validar?: Validador;
}

const REGLAS: Record<ServicioEntorno, Regla[]> = {
  web: [
    { nombre: "DATABASE_URL", validar: urlPostgres },
    { nombre: "AUTH_DATABASE_URL", validar: urlPostgres },
    { nombre: "REDIS_URL", validar: urlRedis },
    { nombre: "BETTER_AUTH_SECRET", validar: largoMinimo(32) },
    { nombre: "BETTER_AUTH_URL", validar: urlHttps },
    { nombre: "AUTH_CLIENT_IP_HEADER", validar: nombreDeHeader },
    { nombre: "PAGOS_TOKENS_KEY", validar: clave32 },
    {
      nombre: "WHATSAPP_TOKENS_KEY",
      validar: (v, env) => clave32(v, env) ?? distintaDe("PAGOS_TOKENS_KEY")(v, env),
    },
    { nombre: "ALERTAS_CODIGO_SECRET", validar: largoMinimo(16) },
    { nombre: "RESEND_API_KEY" },
    { nombre: "EMAIL_FROM" },
  ],
  worker: [
    { nombre: "REDIS_URL", validar: urlRedis },
    { nombre: "WORKER_DATABASE_URL", validar: urlPostgres },
    { nombre: "BOT_DATABASE_URL", validar: urlPostgres },
    { nombre: "PAGOS_TOKENS_KEY", validar: clave32 },
    {
      nombre: "WHATSAPP_TOKENS_KEY",
      validar: (v, env) => clave32(v, env) ?? distintaDe("PAGOS_TOKENS_KEY")(v, env),
    },
    { nombre: "ALERTAS_CODIGO_SECRET", validar: largoMinimo(16) },
    { nombre: "MP_WEBHOOK_SECRET" },
    { nombre: "MP_NOTIFICATION_URL", validar: urlWebhookMp },
    // El worker no arranca en producción con WhatsApp simulado (apps/worker/src/index.ts).
    { nombre: "WA_APP_ID" },
    { nombre: "WA_APP_SECRET" },
    { nombre: "WA_VERIFY_TOKEN" },
  ],
};

/** Nombres obligatorios en producción, en el orden en que se informan. */
export const REQUERIDAS: Record<ServicioEntorno, readonly string[]> = {
  web: REGLAS.web.map((r) => r.nombre),
  worker: REGLAS.worker.map((r) => r.nombre),
};

/**
 * Variables que se documentan como opcionales: sin ellas el módulo queda en modo simulado o sin configurar.
 * Los topes y períodos de ajuste fino del worker (`BOT_*`, `PANEL_*`, `WA_AUDIO_MAX_BYTES`, ...) tienen valores por
 * defecto y se documentan en `apps/worker/README.md`. Los pares (`MP_CLIENT_ID` + `MP_CLIENT_SECRET`, `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET`) se validan juntos.
 */
export const OPCIONALES: Record<ServicioEntorno, readonly string[]> = {
  web: [
    "BETTER_AUTH_TRUSTED_ORIGINS",
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "MP_CLIENT_ID",
    "MP_CLIENT_SECRET",
    "MP_REDIRECT_URI",
    "WA_APP_ID",
    "WA_APP_SECRET",
    "WA_EMBEDDED_SIGNUP_CONFIG_ID",
    "WA_GRAPH_VERSION",
    "DEEPSEEK_API_KEY",
    "DEEPSEEK_MODEL",
    "GROQ_API_KEY",
    "ASISTENTE_RATE_LIMIT_POR_MINUTO",
  ],
  worker: [
    "MP_CLIENT_ID",
    "MP_CLIENT_SECRET",
    "DEEPSEEK_API_KEY",
    "DEEPSEEK_MODEL",
    "GROQ_API_KEY",
    "WA_GRAPH_VERSION",
    "WA_TEMPLATE_IDIOMA",
    "WA_TEMPLATE_LINK_SENA",
    "WA_TEMPLATE_TURNO_CONFIRMADO",
    "WA_TEMPLATE_RECORDATORIO",
    "WA_TEMPLATE_VERIFICACION",
    "WA_TEMPLATE_ALERTA_SENA",
    "WA_TEMPLATE_ALERTA_CANCELADO",
    "WA_TEMPLATE_ALERTA_ALGO_MAL",
    "WA_TEMPLATE_ALERTA_RESUMEN_DIARIO",
    "WA_TEMPLATE_ALERTA_RESUMEN_SEMANAL",
  ],
};

const PARES_OPCIONALES: ReadonlyArray<readonly [string, string]> = [
  ["MP_CLIENT_ID", "MP_CLIENT_SECRET"],
  ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
];

const presente = (env: Env, nombre: string): string | undefined => {
  const v = env[nombre]?.trim();
  return v ? v : undefined;
};

/** Revisa el entorno del servicio sin lanzar; el resultado nunca contiene valores. */
export function validarEntorno(servicio: ServicioEntorno, env: Env): ResultadoEntorno {
  const faltantes: string[] = [];
  const invalidas: VariableInvalida[] = [];
  for (const regla of REGLAS[servicio]) {
    const valor = presente(env, regla.nombre);
    if (valor === undefined) {
      faltantes.push(regla.nombre);
      continue;
    }
    const motivo = regla.validar?.(valor, env);
    if (motivo) invalidas.push({ nombre: regla.nombre, motivo });
  }
  for (const [a, b] of PARES_OPCIONALES) {
    if (!OPCIONALES[servicio].includes(a)) continue;
    const tieneA = presente(env, a) !== undefined;
    const tieneB = presente(env, b) !== undefined;
    if (tieneA !== tieneB) {
      invalidas.push({
        nombre: tieneA ? b : a,
        motivo: `se necesita junto con ${tieneA ? a : b}, o ninguna de las dos`,
      });
    }
  }
  return { faltantes, invalidas };
}

/**
 * Con `NODE_ENV=production`, lanza `EntornoInvalidoError` (UN mensaje con todos los nombres que faltan o están
 * mal) si el entorno no sirve para arrancar `servicio`. Fuera de producción no hace nada: ahí cada módulo cae a
 * valores de desarrollo y avisa.
 */
export function exigirEntornoProduccion(servicio: ServicioEntorno, env: Env = process.env): void {
  if (env.NODE_ENV !== "production") return;
  const resultado = validarEntorno(servicio, env);
  if (resultado.faltantes.length > 0 || resultado.invalidas.length > 0) {
    throw new EntornoInvalidoError(servicio, resultado);
  }
}
