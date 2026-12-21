import { configVacia } from "@turnia/core";
import { type ConfigAplicada, ConfigError } from "@turnia/db";
import { describe, expect, it, vi } from "vitest";
import { aplicarPropuesta, type DepsAplicar } from "./aplicar";

const NEGOCIO = "11111111-1111-4111-8111-111111111111";
const AJENO = "99999999-9999-4999-8999-999999999999";
const USUARIO = "22222222-2222-4222-8222-222222222222";

const propuestaValida = () => ({
  ...configVacia(),
  servicios: [
    {
      clave: "alisado",
      nombre: "Alisado",
      duracionMin: 120,
      precio: 35000,
      margenMin: 0,
      sena: { tipo: "heredar" },
      activo: true,
    },
  ],
});

const aplicada: ConfigAplicada = { version: "v2", cambios: [], desactivados: [] };

function deps(impl?: DepsAplicar["aplicarConfig"]) {
  const aplicarConfig = vi.fn(impl ?? (async () => aplicada));
  return { deps: { aplicarConfig } satisfies DepsAplicar, aplicarConfig };
}
const owner = { usuarioId: USUARIO, negocioId: NEGOCIO, rol: "owner" };

describe("aplicarPropuesta", () => {
  it("re-valida con ConfigNegocioSchema y pasa la propuesta parseada, no la del cliente", async () => {
    const { deps: d, aplicarConfig } = deps();
    const r = await aplicarPropuesta(d, owner, { propuesta: propuestaValida(), version: "v1" });
    expect(r).toEqual({ ok: true, version: "v2", cambios: [], desactivados: [] });
    expect(aplicarConfig).toHaveBeenCalledTimes(1);
    const [ctx, input] = aplicarConfig.mock.calls[0] as NonNullable<
      (typeof aplicarConfig.mock.calls)[0]
    >;
    expect(ctx).toEqual({ usuarioId: USUARIO, negocioId: NEGOCIO });
    expect(input.versionEsperada).toBe("v1");
    expect(input.propuesta).toEqual(propuestaValida());
  });

  it("rechaza una propuesta inválida sin tocar la base", async () => {
    const { deps: d, aplicarConfig } = deps();
    const mala = { ...propuestaValida(), servicios: [{ clave: "x" }], campoExtra: 1 };
    const r = await aplicarPropuesta(d, owner, { propuesta: mala, version: "v1" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.mensaje).toMatch(/no es válida/);
      expect(r.detalles.length).toBeGreaterThan(0);
    }
    expect(aplicarConfig).not.toHaveBeenCalled();
  });

  it("rechaza basura (no objeto, null) sin tocar la base", async () => {
    const { deps: d, aplicarConfig } = deps();
    for (const propuesta of [null, "x", 3, [], undefined]) {
      const r = await aplicarPropuesta(d, owner, { propuesta, version: "v1" });
      expect(r.ok).toBe(false);
    }
    expect(aplicarConfig).not.toHaveBeenCalled();
  });

  it("limita el tamaño de la propuesta", async () => {
    const { deps: d, aplicarConfig } = deps();
    const enorme = { ...propuestaValida(), notas: "a".repeat(300_000) };
    const r = await aplicarPropuesta(d, owner, { propuesta: enorme, version: "v1" });
    expect(r).toMatchObject({ ok: false, mensaje: "La propuesta es demasiado grande." });
    expect(aplicarConfig).not.toHaveBeenCalled();
  });

  it("el staff no aplica y no se llega a la base", async () => {
    const { deps: d, aplicarConfig } = deps();
    const r = await aplicarPropuesta(
      d,
      { ...owner, rol: "staff" },
      {
        propuesta: propuestaValida(),
        version: "v1",
      },
    );
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.mensaje).toMatch(/solo el dueño/i);
    expect(aplicarConfig).not.toHaveBeenCalled();
  });

  it("el negocio sale de la sesión: un negocioId del cliente se ignora", async () => {
    const { deps: d, aplicarConfig } = deps();
    const entrada = {
      propuesta: propuestaValida(),
      version: "v1",
      negocioId: AJENO,
      usuarioId: AJENO,
    };
    await aplicarPropuesta(d, owner, entrada);
    expect(
      (aplicarConfig.mock.calls[0] as NonNullable<(typeof aplicarConfig.mock.calls)[0]>)[0],
    ).toEqual({ usuarioId: USUARIO, negocioId: NEGOCIO });
  });

  it("exige una versión de texto", async () => {
    const { deps: d, aplicarConfig } = deps();
    for (const version of [undefined, 3, "", "x".repeat(200)]) {
      const r = await aplicarPropuesta(d, owner, { propuesta: propuestaValida(), version });
      expect(r.ok).toBe(false);
    }
    expect(aplicarConfig).not.toHaveBeenCalled();
  });

  it("traduce los ConfigError a mensajes en español", async () => {
    const casos: [ConfigError, RegExp][] = [
      [new ConfigError("version_desactualizada", "x"), /cambió mientras charlabas/],
      [new ConfigError("solo_owner", "x"), /solo el dueño/i],
      [new ConfigError("sin_acceso", "x"), /no tenés acceso/i],
      [new ConfigError("propuesta_invalida", "x", ["servicios.0: mal"]), /no es válida/],
      [new ConfigError("error_base", "SELECT secreto"), /No pudimos aplicar/],
    ];
    for (const [error, patron] of casos) {
      const { deps: d } = deps(async () => {
        throw error;
      });
      const r = await aplicarPropuesta(d, owner, { propuesta: propuestaValida(), version: "v1" });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.mensaje).toMatch(patron);
        expect(JSON.stringify(r)).not.toContain("SELECT");
      }
    }
  });

  it("un error inesperado da un mensaje genérico sin filtrar detalles", async () => {
    const { deps: d } = deps(async () => {
      throw new Error("password=hunter2 connection refused");
    });
    const r = await aplicarPropuesta(d, owner, { propuesta: propuestaValida(), version: "v1" });
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).not.toContain("hunter2");
  });

  it("informa los desactivados", async () => {
    const desactivados = [
      { entidad: "servicio" as const, clave: "corte", nombre: "Corte", turnosFuturos: 2 },
    ];
    const { deps: d } = deps(async () => ({ ...aplicada, desactivados }));
    const r = await aplicarPropuesta(d, owner, { propuesta: propuestaValida(), version: "v1" });
    expect(r).toMatchObject({ ok: true, desactivados });
  });

  it("los mensajes de validación salen en español (sin textos por defecto en inglés)", async () => {
    const { deps: d, aplicarConfig } = deps();
    for (const propuesta of [undefined, null, "x", 3]) {
      const r = await aplicarPropuesta(d, owner, { propuesta, version: "v1" });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        const texto = [r.mensaje, ...r.detalles].join(" | ");
        expect(texto).not.toMatch(/Invalid input|expected|received|Unrecognized|Required/i);
        expect(texto).toMatch(/[a-záéíóú]/i);
      }
    }
    expect(aplicarConfig).not.toHaveBeenCalled();
  });

  it("mantiene los mensajes propios del esquema y rechaza claves desconocidas anidadas", async () => {
    const { deps: d, aplicarConfig } = deps();
    const base = propuestaValida();
    const anidada = { ...base, servicios: [{ ...base.servicios[0], descuento: 50 }] };
    const r = await aplicarPropuesta(d, owner, { propuesta: anidada, version: "v1" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.detalles.join("|")).toMatch(/servicios\.0/);
      expect(r.detalles.join("|")).not.toMatch(/Unrecognized|Invalid/);
    }
    expect(aplicarConfig).not.toHaveBeenCalled();
  });

  it("MAX_BYTES_PROPUESTA: una propuesta de 3000 servicios se rechaza por tamaño", async () => {
    const { deps: d, aplicarConfig } = deps();
    const servicio = propuestaValida().servicios[0] as Record<string, unknown>;
    const enorme = {
      ...propuestaValida(),
      servicios: Array.from({ length: 3000 }, (_, i) => ({
        ...servicio,
        clave: `s${i}`,
        nombre: `Servicio ${i}`,
      })),
    };
    const r = await aplicarPropuesta(d, owner, { propuesta: enorme, version: "v1" });
    expect(r).toMatchObject({ ok: false, mensaje: "La propuesta es demasiado grande." });
    expect(aplicarConfig).not.toHaveBeenCalled();
  });
});
