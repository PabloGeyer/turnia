import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cifrarToken, descifrarToken } from "@turnia/core";
import { generarPkce } from "@turnia/pagos";

/** Cookie (httpOnly, cifrada) con el state, el verifier PKCE y a quién pertenece el flujo. */
export const COOKIE_ESTADO_OAUTH = "turnia_mp_oauth";
export const RUTA_CALLBACK = "/api/pagos/mp/callback";
export const ESTADO_OAUTH_TTL_MS = 10 * 60 * 1000;

export type CodigoEstadoOauth =
  | "estado_invalido"
  | "estado_vencido"
  | "estado_usado"
  | "estado_otro_usuario"
  | "estado_otro_negocio";

export interface EstadoOauthCreado {
  /** Va en la URL de autorización (único dato del flujo que sale del servidor). */
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  /** Valor de la cookie: JSON cifrado con AES-256-GCM (autenticado: detecta manipulación). */
  cookie: string;
  expiraAt: Date;
}

/** Subclave propia del flujo, derivada de la clave de tokens (no se reutiliza tal cual). */
function subclave(clave: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac("sha256", clave).update("turnia:mp-oauth-state:v1").digest());
}

export function crearEstadoOauth(i: {
  usuarioId: string;
  negocioId: string;
  ahora: Date;
  clave: Uint8Array;
}): EstadoOauthCreado {
  const state = randomBytes(32).toString("base64url");
  const { codeVerifier, codeChallenge } = generarPkce();
  const expiraAt = new Date(i.ahora.getTime() + ESTADO_OAUTH_TTL_MS);
  const cookie = cifrarToken(
    JSON.stringify({
      s: state,
      v: codeVerifier,
      u: i.usuarioId,
      n: i.negocioId,
      e: expiraAt.getTime(),
    }),
    subclave(i.clave),
  );
  return { state, codeVerifier, codeChallenge, cookie, expiraAt };
}

/** Registro de states ya consumidos (por proceso; ver README: la cookie borrada es la otra mitad). */
export interface RegistroUsados {
  /** `true` si es la primera vez (y lo marca); `false` si ya estaba. */
  consumir(state: string, expiraAtMs: number, ahoraMs: number): boolean;
  yaUsado(state: string): boolean;
}

export function crearRegistroUsados(): RegistroUsados {
  const usados = new Map<string, number>();
  const hash = (s: string) => createHash("sha256").update(s).digest("base64url");
  return {
    yaUsado: (s) => usados.has(hash(s)),
    consumir(state, expiraAtMs, ahoraMs) {
      for (const [k, e] of usados) if (e <= ahoraMs) usados.delete(k);
      const k = hash(state);
      if (usados.has(k)) return false;
      usados.set(k, expiraAtMs);
      return true;
    },
  };
}

export type ResultadoEstado =
  | { ok: true; codeVerifier: string }
  | { ok: false; codigo: CodigoEstadoOauth };

const invalido = { ok: false, codigo: "estado_invalido" } as const;

function iguales(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Valida el `state` del callback contra la cookie: coincidencia exacta, no vencido, mismo usuario y
 * mismo negocio, un solo uso. Un intento inválido no consume el estado; uno válido sí.
 */
export function validarEstadoOauth(i: {
  cookie: string | undefined;
  state: string | undefined;
  usuarioId: string;
  negocioId: string;
  ahora: Date;
  clave: Uint8Array;
  usados: RegistroUsados;
}): ResultadoEstado {
  if (!i.cookie || !i.state) return invalido;
  let p: { s: string; v: string; u: string; n: string; e: number };
  try {
    const crudo: unknown = JSON.parse(descifrarToken(i.cookie, subclave(i.clave)));
    const o = crudo as Record<string, unknown>;
    if (
      typeof o?.s !== "string" ||
      typeof o.v !== "string" ||
      typeof o.u !== "string" ||
      typeof o.n !== "string" ||
      typeof o.e !== "number"
    ) {
      return invalido;
    }
    p = { s: o.s, v: o.v, u: o.u, n: o.n, e: o.e };
  } catch {
    return invalido;
  }
  if (!iguales(p.s, i.state)) return invalido;
  if (i.ahora.getTime() >= p.e) return { ok: false, codigo: "estado_vencido" };
  if (p.u !== i.usuarioId) return { ok: false, codigo: "estado_otro_usuario" };
  if (p.n !== i.negocioId) return { ok: false, codigo: "estado_otro_negocio" };
  if (!i.usados.consumir(p.s, p.e, i.ahora.getTime())) {
    return { ok: false, codigo: "estado_usado" };
  }
  return { ok: true, codeVerifier: p.v };
}

export function opcionesCookieEstado(nodeEnv: string | undefined = process.env.NODE_ENV) {
  return {
    httpOnly: true,
    // Lax: el callback llega como navegación de primer nivel desde Mercado Pago.
    sameSite: "lax" as const,
    secure: nodeEnv === "production",
    path: RUTA_CALLBACK,
    maxAge: ESTADO_OAUTH_TTL_MS / 1000,
  };
}
