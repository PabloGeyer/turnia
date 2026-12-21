import { Redis } from "ioredis";

export const LIMITE_POR_DEFECTO = 10;
const LIMITE_MAXIMO = 10_000;
const VENTANA_SEG = 60;

export interface ResultadoLimite {
  permitido: boolean;
  /** Segundos hasta que se libera cupo (solo si `permitido` es false). */
  reintentarEnSeg: number;
}

export interface LimitadorTurnos {
  consumir(clave: string): Promise<ResultadoLimite>;
}

/** Turnos por minuto y usuario, de `ASISTENTE_RATE_LIMIT_POR_MINUTO` (entero > 0; si no, 10). */
export function limitePorMinutoDesdeEnv(env: Record<string, string | undefined>): number {
  const crudo = env.ASISTENTE_RATE_LIMIT_POR_MINUTO?.trim();
  if (!crudo || !/^\d+$/.test(crudo)) return LIMITE_POR_DEFECTO;
  const n = Number(crudo);
  return n >= 1 && n <= LIMITE_MAXIMO ? n : LIMITE_POR_DEFECTO;
}

/** Ventana fija en memoria: por proceso (en dev/tests, o de respaldo si Redis falla). */
export function crearLimitadorMemoria(opciones: {
  max: number;
  ventanaMs: number;
  ahora?: () => number;
}): LimitadorTurnos {
  const ahora = opciones.ahora ?? Date.now;
  const ventanas = new Map<string, { inicio: number; usados: number }>();
  return {
    async consumir(clave) {
      const t = ahora();
      if (ventanas.size > 10_000) {
        for (const [k, v] of ventanas) if (t - v.inicio >= opciones.ventanaMs) ventanas.delete(k);
      }
      let v = ventanas.get(clave);
      if (!v || t - v.inicio >= opciones.ventanaMs) {
        v = { inicio: t, usados: 0 };
        ventanas.set(clave, v);
      }
      if (v.usados >= opciones.max) {
        const restante = Math.ceil((v.inicio + opciones.ventanaMs - t) / 1000);
        return { permitido: false, reintentarEnSeg: Math.max(1, restante) };
      }
      v.usados++;
      return { permitido: true, reintentarEnSeg: 0 };
    },
  };
}

/** Lo mínimo de ioredis que usamos (se reemplaza en tests). */
export interface RedisMinimo {
  incr(clave: string): Promise<number>;
  expire(clave: string, segundos: number): Promise<number>;
  ttl(clave: string): Promise<number>;
}

/**
 * Ventana fija en Redis (compartida entre instancias). Si Redis falla, usa `respaldo` (memoria por
 * instancia): nunca deja pasar sin límite.
 */
export function crearLimitadorRedis(
  redis: RedisMinimo,
  opciones: { max: number; ventanaSeg: number },
  respaldo: LimitadorTurnos,
): LimitadorTurnos {
  return {
    async consumir(clave) {
      try {
        const k = `turnia:asistente:rl:${clave}`;
        const n = await redis.incr(k);
        if (n === 1) await redis.expire(k, opciones.ventanaSeg);
        if (n <= opciones.max) return { permitido: true, reintentarEnSeg: 0 };
        const ttl = await redis.ttl(k);
        if (ttl < 0) await redis.expire(k, opciones.ventanaSeg);
        return {
          permitido: false,
          reintentarEnSeg: ttl > 0 ? ttl : opciones.ventanaSeg,
        };
      } catch {
        return respaldo.consumir(clave);
      }
    },
  };
}

let cacheado: LimitadorTurnos | undefined;

/**
 * Limitador del proceso: Redis si hay `REDIS_URL`, memoria si no. Con memoria, cada instancia de la
 * app cuenta por separado (el tope efectivo es `max` × instancias); con Redis el cupo es global.
 */
export function limitadorDesdeEnv(
  env: Record<string, string | undefined> = process.env,
): LimitadorTurnos {
  if (cacheado) return cacheado;
  const max = limitePorMinutoDesdeEnv(env);
  const memoria = crearLimitadorMemoria({ max, ventanaMs: VENTANA_SEG * 1000 });
  const url = env.REDIS_URL?.trim();
  if (!url) {
    cacheado = memoria;
    return cacheado;
  }
  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 2000,
  });
  // Un error de conexión no debe tirar el proceso; cada consumo cae al respaldo.
  redis.on("error", () => {});
  cacheado = crearLimitadorRedis(redis, { max, ventanaSeg: VENTANA_SEG }, memoria);
  return cacheado;
}
