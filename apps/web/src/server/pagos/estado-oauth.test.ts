import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  crearEstadoOauth,
  crearRegistroUsados,
  ESTADO_OAUTH_TTL_MS,
  validarEstadoOauth,
} from "./estado-oauth";

const clave = new Uint8Array(32).fill(7);
const otraClave = new Uint8Array(32).fill(9);
const U = "11111111-1111-4111-8111-111111111111";
const N = "22222222-2222-4222-8222-222222222222";
const t0 = new Date("2026-01-01T12:00:00Z");

function nuevo() {
  return crearEstadoOauth({ usuarioId: U, negocioId: N, ahora: t0, clave });
}
function validar(
  e: ReturnType<typeof nuevo>,
  o: Partial<Parameters<typeof validarEstadoOauth>[0]> = {},
) {
  return validarEstadoOauth({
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

describe("estado OAuth", () => {
  it("genera state aleatorio (≥ 43 chars base64url) y PKCE S256 coherente", () => {
    const a = nuevo();
    const b = nuevo();
    expect(a.state).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(a.state).not.toBe(b.state);
    expect(a.codeChallenge).toBe(createHash("sha256").update(a.codeVerifier).digest("base64url"));
  });

  it("ida y vuelta: devuelve el code_verifier original", () => {
    const e = nuevo();
    expect(validar(e)).toEqual({ ok: true, codeVerifier: e.codeVerifier });
  });

  it("la cookie no contiene el verifier ni el state en claro", () => {
    const e = nuevo();
    expect(e.cookie).not.toContain(e.codeVerifier);
    expect(e.cookie).not.toContain(e.state);
  });

  it("vencido a los 10 minutos", () => {
    const e = nuevo();
    const justo = new Date(t0.getTime() + ESTADO_OAUTH_TTL_MS - 1);
    expect(validar(e, { ahora: justo }).ok).toBe(true);
    const tarde = new Date(t0.getTime() + ESTADO_OAUTH_TTL_MS);
    expect(validar(e, { ahora: tarde })).toEqual({ ok: false, codigo: "estado_vencido" });
  });

  it("un solo uso", () => {
    const e = nuevo();
    const usados = crearRegistroUsados();
    expect(validar(e, { usados }).ok).toBe(true);
    expect(validar(e, { usados })).toEqual({ ok: false, codigo: "estado_usado" });
  });

  it("otro usuario / otro negocio", () => {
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

  it("state distinto, ausente o cookie manipulada/ajena/ausente → inválido", () => {
    const e = nuevo();
    const inval = { ok: false, codigo: "estado_invalido" };
    expect(validar(e, { state: `${e.state}x` })).toEqual(inval);
    expect(validar(e, { state: "" })).toEqual(inval);
    expect(validar(e, { cookie: undefined })).toEqual(inval);
    expect(validar(e, { cookie: `${e.cookie.slice(0, -2)}AA` })).toEqual(inval);
    expect(validar(e, { cookie: "basura" })).toEqual(inval);
    expect(validar(e, { clave: otraClave })).toEqual(inval);
    expect(validar(nuevo(), { state: e.state })).toEqual(inval);
  });

  it("un intento inválido no consume el estado", () => {
    const e = nuevo();
    const usados = crearRegistroUsados();
    expect(validar(e, { usados, state: "mal" }).ok).toBe(false);
    expect(validar(e, { usados }).ok).toBe(true);
  });
});
