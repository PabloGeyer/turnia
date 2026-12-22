import { describe, expect, it } from "vitest";
import { crearEstadoOauth, crearRegistroUsados } from "../pagos/estado-oauth";
import {
  COOKIE_SIGNUP,
  crearEstadoSignup,
  ESTADO_SIGNUP_TTL_MS,
  opcionesCookieSignup,
  RUTA_SIGNUP,
  validarEstadoSignup,
} from "./estado-signup";

const clave = new Uint8Array(32).fill(7);
const otraClave = new Uint8Array(32).fill(9);
const U = "11111111-1111-4111-8111-111111111111";
const N = "22222222-2222-4222-8222-222222222222";
const t0 = new Date("2026-01-01T12:00:00Z");

const nuevo = () => crearEstadoSignup({ usuarioId: U, negocioId: N, ahora: t0, clave });
function validar(
  e: ReturnType<typeof nuevo>,
  o: Partial<Parameters<typeof validarEstadoSignup>[0]> = {},
) {
  return validarEstadoSignup({
    cookie: e.cookie,
    state: e.state,
    usuarioId: U,
    negocioId: N,
    ahora: t0,
    clave,
    usados: crearRegistroUsados(),
    ...o,
  });
}

describe("estado del Embedded Signup", () => {
  it("state aleatorio de ≥ 43 caracteres y cookie que no lo contiene en claro", () => {
    const a = nuevo();
    expect(a.state).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(a.state).not.toBe(nuevo().state);
    expect(a.cookie).not.toContain(a.state);
    expect(validar(a)).toEqual({ ok: true });
  });

  it("vence a los 10 minutos", () => {
    const e = nuevo();
    expect(validar(e, { ahora: new Date(t0.getTime() + ESTADO_SIGNUP_TTL_MS - 1) }).ok).toBe(true);
    expect(validar(e, { ahora: new Date(t0.getTime() + ESTADO_SIGNUP_TTL_MS) })).toEqual({
      ok: false,
      codigo: "estado_vencido",
    });
  });

  it("un solo uso", () => {
    const e = nuevo();
    const usados = crearRegistroUsados();
    expect(validar(e, { usados }).ok).toBe(true);
    expect(validar(e, { usados })).toEqual({ ok: false, codigo: "estado_usado" });
  });

  it("otro usuario y otro negocio", () => {
    const e = nuevo();
    expect(validar(e, { usuarioId: "33333333-3333-4333-8333-333333333333" })).toEqual({
      ok: false,
      codigo: "estado_otro_usuario",
    });
    expect(validar(e, { negocioId: "44444444-4444-4444-8444-444444444444" })).toEqual({
      ok: false,
      codigo: "estado_otro_negocio",
    });
  });

  it("state distinto, ausente, cookie manipulada, ajena, clave distinta o de otro flujo → inválido", () => {
    const e = nuevo();
    const inval = { ok: false, codigo: "estado_invalido" };
    expect(validar(e, { state: `${e.state}x` })).toEqual(inval);
    expect(validar(e, { state: "" })).toEqual(inval);
    expect(validar(e, { cookie: undefined })).toEqual(inval);
    expect(validar(e, { cookie: `${e.cookie.slice(0, -2)}AA` })).toEqual(inval);
    expect(validar(e, { clave: otraClave })).toEqual(inval);
    expect(validar(nuevo(), { state: e.state })).toEqual(inval);
    // La cookie de Mercado Pago, con la misma clave, no sirve acá (subclave por flujo).
    const mp = crearEstadoOauth({ usuarioId: U, negocioId: N, ahora: t0, clave });
    expect(validar(e, { cookie: mp.cookie, state: mp.state })).toEqual(inval);
  });

  it("un intento inválido no consume el estado", () => {
    const e = nuevo();
    const usados = crearRegistroUsados();
    expect(validar(e, { usados, state: "mal" }).ok).toBe(false);
    expect(validar(e, { usados }).ok).toBe(true);
  });

  it("cookie httpOnly, SameSite=Lax, Secure en producción y acotada a la ruta", () => {
    expect(COOKIE_SIGNUP).not.toBe("turnia_mp_oauth");
    const p = opcionesCookieSignup("production");
    expect(p).toMatchObject({ httpOnly: true, sameSite: "lax", secure: true, path: RUTA_SIGNUP });
    expect(opcionesCookieSignup("development").secure).toBe(false);
  });
});
