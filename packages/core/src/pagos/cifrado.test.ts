import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CifradoError, cifrarToken, claveDesdeEnv, descifrarToken } from "./cifrado.js";

const clave = randomBytes(32);

function codigoDe(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CifradoError);
    return (e as CifradoError).codigo;
  }
  return undefined;
}

describe("claveDesdeEnv", () => {
  it("parsea 32 bytes en base64", () => {
    const k = claveDesdeEnv(clave.toString("base64"));
    expect(Buffer.from(k).equals(clave)).toBe(true);
  });
  it("rechaza largo incorrecto o vacío con mensaje claro", () => {
    expect(() => claveDesdeEnv(randomBytes(16).toString("base64"))).toThrow(
      "PAGOS_TOKENS_KEY debe ser una clave de 32 bytes en base64",
    );
    expect(codigoDe(() => claveDesdeEnv(""))).toBe("clave_invalida");
    expect(codigoDe(() => claveDesdeEnv(undefined))).toBe("clave_invalida");
  });
});

describe("cifrarToken / descifrarToken", () => {
  it("round trip, con unicode", () => {
    for (const t of ["APP_USR-123", "", "tókén ñ 🔐"]) {
      expect(descifrarToken(cifrarToken(t, clave), clave)).toBe(t);
    }
  });
  it("formato v1:iv:tag:ct base64url, IV aleatorio de 12 bytes", () => {
    const a = cifrarToken("x", clave);
    const b = cifrarToken("x", clave);
    expect(a).not.toBe(b);
    const [v, iv, tag] = a.split(":");
    expect(v).toBe("v1");
    expect(Buffer.from(iv as string, "base64url")).toHaveLength(12);
    expect(Buffer.from(tag as string, "base64url")).toHaveLength(16);
    expect(a).not.toContain("x:".repeat(3));
  });
  it("tamper de iv, tag o ciphertext → error tipado", () => {
    const [v, iv, tag, ct] = cifrarToken("secreto", clave).split(":") as [
      string,
      string,
      string,
      string,
    ];
    const flip = (s: string) => {
      const b = Buffer.from(s, "base64url");
      b[0] = (b[0] as number) ^ 1;
      return b.toString("base64url");
    };
    for (const malo of [
      [v, flip(iv), tag, ct],
      [v, iv, flip(tag), ct],
      [v, iv, tag, flip(ct)],
    ]) {
      expect(codigoDe(() => descifrarToken(malo.join(":"), clave))).toBe("descifrado_fallido");
    }
  });
  it("clave incorrecta → error tipado", () => {
    expect(codigoDe(() => descifrarToken(cifrarToken("s", clave), randomBytes(32)))).toBe(
      "descifrado_fallido",
    );
  });
  it("largo de clave incorrecto", () => {
    expect(codigoDe(() => cifrarToken("s", randomBytes(16)))).toBe("clave_invalida");
    expect(codigoDe(() => descifrarToken(cifrarToken("s", clave), randomBytes(31)))).toBe(
      "clave_invalida",
    );
  });
  it("versión desconocida o formato inválido", () => {
    const [, iv, tag, ct] = cifrarToken("s", clave).split(":");
    expect(codigoDe(() => descifrarToken(`v2:${iv}:${tag}:${ct}`, clave))).toBe(
      "version_desconocida",
    );
    expect(codigoDe(() => descifrarToken("basura", clave))).toBe("formato_invalido");
    expect(codigoDe(() => descifrarToken(`v1:${iv}:${tag}`, clave))).toBe("formato_invalido");
    expect(codigoDe(() => descifrarToken(`v1:${iv}:corto:${ct}`, clave))).toBe("formato_invalido");
  });
});
