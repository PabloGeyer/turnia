import { NegocioInvalidoError } from "@turnia/db";
import { describe, expect, it } from "vitest";
import {
  elegirNegocioActivo,
  mensajeErrorNegocio,
  NEGOCIO_ACTIVO_COOKIE,
  negocioActivoCookieOptions,
  puedeSeleccionar,
} from "./activo";

const a = {
  id: "11111111-1111-4111-8111-111111111111",
  nombre: "A",
  rubro: "spa",
  rol: "owner" as const,
};
const b = {
  id: "22222222-2222-4222-8222-222222222222",
  nombre: "B",
  rubro: "spa",
  rol: "staff" as const,
};
const ajeno = "33333333-3333-4333-8333-333333333333";

describe("elegirNegocioActivo", () => {
  it("devuelve null si el usuario no tiene negocios", () => {
    expect(elegirNegocioActivo([], a.id)).toBeNull();
    expect(elegirNegocioActivo([], undefined)).toBeNull();
  });

  it("respeta la cookie cuando apunta a un negocio del usuario", () => {
    expect(elegirNegocioActivo([a, b], b.id)).toBe(b);
  });

  it("ignora una cookie de un negocio ajeno y cae al primero", () => {
    expect(elegirNegocioActivo([a, b], ajeno)).toBe(a);
  });

  it("sin cookie, o con basura, cae al primero", () => {
    expect(elegirNegocioActivo([a, b], undefined)).toBe(a);
    expect(elegirNegocioActivo([a, b], "' or 1=1 --")).toBe(a);
  });
});

describe("puedeSeleccionar", () => {
  it("solo permite negocios a los que pertenece el usuario", () => {
    expect(puedeSeleccionar([a, b], b.id)).toBe(true);
    expect(puedeSeleccionar([a, b], ajeno)).toBe(false);
    expect(puedeSeleccionar([a, b], "")).toBe(false);
    expect(puedeSeleccionar([], a.id)).toBe(false);
  });
});

describe("cookie de negocio activo", () => {
  it("es httpOnly, sameSite lax y de todo el sitio", () => {
    expect(NEGOCIO_ACTIVO_COOKIE).toBe("turnia_negocio");
    expect(negocioActivoCookieOptions("development")).toEqual({
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
    });
  });

  it("es secure en producción", () => {
    expect(negocioActivoCookieOptions("production").secure).toBe(true);
  });
});

describe("mensajeErrorNegocio", () => {
  it("traduce los errores de validación por campo", () => {
    expect(mensajeErrorNegocio(new NegocioInvalidoError("nombre", "x"))).toBe(
      "Revisá el nombre: tiene que tener entre 1 y 80 caracteres.",
    );
    expect(mensajeErrorNegocio(new NegocioInvalidoError("rubro", "x"))).toBe(
      "Revisá el rubro: tiene que tener entre 1 y 60 caracteres.",
    );
  });

  it("no filtra detalles de otros errores", () => {
    expect(mensajeErrorNegocio(new Error("connection refused at 10.0.0.1"))).toBe(
      "No pudimos crear el negocio. Probá de nuevo.",
    );
  });
});
