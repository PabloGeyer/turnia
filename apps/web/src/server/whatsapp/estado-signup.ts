import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cifrarToken, descifrarToken } from "@turnia/core";
import type { RegistroUsados } from "../pagos/estado-oauth";

/**
 * `state` del Embedded Signup. El SDK de Meta no devuelve un `state` propio, así que Turnia lo
 * emite al iniciar (server action) y el navegador lo manda de vuelta junto al `code`: la cookie
 * cifrada y httpOnly lo liga al usuario, al negocio y al navegador que inició el flujo.
 */
export const COOKIE_SIGNUP = "turnia_wa_signup";
export const RUTA_SIGNUP = "/api/whatsapp/signup";
export const ESTADO_SIGNUP_TTL_MS = 10 * 60 * 1000;

export type CodigoEstadoSignup =
  | "estado_invalido"
  | "estado_vencido"
  | "estado_usado"
  | "estado_otro_usuario"
  | "estado_otro_negocio";

export interface EstadoSignupCreado {
  state: string;
  /** Valor de la cookie: JSON cifrado con AES-256-GCM (autenticado: detecta manipulación). */
  cookie: string;
  expiraAt: Date;
}

/** Subclave propia del flujo (distinta de la de Mercado Pago: una cookie no sirve en el otro flujo). */
function subclave(clave: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac("sha256", clave).update("turnia:wa-signup-state:v1").digest());
}

export function crearEstadoSignup(i: {
  usuarioId: string;
  negocioId: string;
  ahora: Date;
  clave: Uint8Array;
}): EstadoSignupCreado {
  const state = randomBytes(32).toString("base64url");
  const expiraAt = new Date(i.ahora.getTime() + ESTADO_SIGNUP_TTL_MS);
  const cookie = cifrarToken(
    JSON.stringify({ s: state, u: i.usuarioId, n: i.negocioId, e: expiraAt.getTime() }),
    subclave(i.clave),
  );
  return { state, cookie, expiraAt };
}

export type ResultadoEstadoSignup = { ok: true } | { ok: false; codigo: CodigoEstadoSignup };

const invalido = { ok: false, codigo: "estado_invalido" } as const;

function iguales(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Coincidencia exacta con la cookie, no vencido, mismo usuario y negocio, un solo uso. Un intento
 * inválido no consume el estado; uno válido sí.
 */
export function validarEstadoSignup(i: {
  cookie: string | undefined;
  state: string | undefined;
  usuarioId: string;
  negocioId: string;
  ahora: Date;
  clave: Uint8Array;
  usados: RegistroUsados;
}): ResultadoEstadoSignup {
  if (!i.cookie || !i.state) return invalido;
  let p: { s: string; u: string; n: string; e: number };
  try {
    const o = JSON.parse(descifrarToken(i.cookie, subclave(i.clave))) as Record<string, unknown>;
    if (
      typeof o?.s !== "string" ||
      typeof o.u !== "string" ||
      typeof o.n !== "string" ||
      typeof o.e !== "number"
    ) {
      return invalido;
    }
    p = { s: o.s, u: o.u, n: o.n, e: o.e };
  } catch {
    return invalido;
  }
  if (!iguales(p.s, i.state)) return invalido;
  if (i.ahora.getTime() >= p.e) return { ok: false, codigo: "estado_vencido" };
  if (p.u !== i.usuarioId) return { ok: false, codigo: "estado_otro_usuario" };
  if (p.n !== i.negocioId) return { ok: false, codigo: "estado_otro_negocio" };
  if (!i.usados.consumir(p.s, p.e, i.ahora.getTime())) return { ok: false, codigo: "estado_usado" };
  return { ok: true };
}

export function opcionesCookieSignup(nodeEnv: string | undefined = process.env.NODE_ENV) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: nodeEnv === "production",
    path: RUTA_SIGNUP,
    maxAge: ESTADO_SIGNUP_TTL_MS / 1000,
  };
}
