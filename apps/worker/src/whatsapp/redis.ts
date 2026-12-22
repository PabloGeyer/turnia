import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

const LIBERAR = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const EXTENDER = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

export interface Candado {
  /** Se aborta si el candado se pierde (la renovación ya no lo encuentra): hay que dejar de escribir y de enviar. */
  signal: AbortSignal;
  liberar(): Promise<void>;
}

/**
 * Candado por clave (una conversación se atiende de a un job): `SET NX PX` con un token propio, renovado mientras
 * el job vive y liberado solo por quien lo tiene. Si el proceso muere, vence solo (`ttlMs`). `null` = lo tiene otro.
 */
export async function tomarCandado(
  redis: Redis,
  clave: string,
  ttlMs: number,
): Promise<Candado | null> {
  const token = randomUUID();
  const ok = await redis.set(clave, token, "PX", ttlMs, "NX");
  if (ok !== "OK") return null;
  const perdido = new AbortController();
  const timer = setInterval(
    () => {
      // Si no se puede renovar (la clave ya no es nuestra, o Redis falla) no se sabe si seguimos siendo los dueños:
      // se da por perdido y el turno se corta antes de escribir o enviar nada más.
      const perder = () => {
        clearInterval(timer);
        perdido.abort();
      };
      redis
        .eval(EXTENDER, 1, clave, token, String(ttlMs))
        .then((n) => {
          if (n === 0) perder();
        })
        .catch(perder);
    },
    Math.max(50, Math.floor(ttlMs / 3)),
  );
  timer.unref();
  return {
    signal: perdido.signal,
    async liberar() {
      clearInterval(timer);
      await redis.eval(LIBERAR, 1, clave, token).catch(() => {});
    },
  };
}

/**
 * Cuenta un uso en una ventana fija (`INCR` + `EXPIRE`): `true` si todavía está dentro del máximo. Fail-open: si Redis
 * falla no se bloquea a nadie (el límite protege costos, no la seguridad).
 */
export async function dentroDelLimite(
  redis: Redis,
  clave: string,
  max: number,
  ventanaSeg: number,
): Promise<boolean> {
  try {
    const n = await redis.incr(clave);
    if (n === 1) await redis.expire(clave, ventanaSeg);
    return n <= max;
  } catch {
    return true;
  }
}
