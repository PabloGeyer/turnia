import { cifrarToken, descifrarToken } from "@turnia/core";
import { describe, expect, it } from "vitest";
import { ClavePagosError, claveTokensDesdeEnv } from "./clave";

const buena = Buffer.alloc(32, 5).toString("base64");

describe("claveTokensDesdeEnv", () => {
  it("usa PAGOS_TOKENS_KEY cuando está", () => {
    const k = claveTokensDesdeEnv({ NODE_ENV: "production", PAGOS_TOKENS_KEY: buena });
    expect(Buffer.from(k).toString("base64")).toBe(buena);
  });

  it("en producción sin clave falla cerrado con mensaje claro", () => {
    expect(() => claveTokensDesdeEnv({ NODE_ENV: "production" })).toThrow(ClavePagosError);
    expect(() => claveTokensDesdeEnv({ NODE_ENV: "production", PAGOS_TOKENS_KEY: "  " })).toThrow(
      /PAGOS_TOKENS_KEY/,
    );
  });

  it("una clave mal formada falla en cualquier entorno (no cae a la de desarrollo)", () => {
    expect(() =>
      claveTokensDesdeEnv({ NODE_ENV: "development", PAGOS_TOKENS_KEY: "corta" }),
    ).toThrow(ClavePagosError);
  });

  it("fuera de producción cae a una clave fija de desarrollo que funciona", () => {
    const k = claveTokensDesdeEnv({ NODE_ENV: "development" });
    expect(descifrarToken(cifrarToken("x", k), k)).toBe("x");
    expect(Buffer.from(claveTokensDesdeEnv({}))).toEqual(Buffer.from(k));
  });
});
