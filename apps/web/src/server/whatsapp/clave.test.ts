import { cifrarToken, descifrarToken } from "@turnia/core";
import { describe, expect, it } from "vitest";
import { ClaveWhatsAppError, claveWhatsAppDesdeEnv } from "./clave";

const buena = Buffer.alloc(32, 5).toString("base64");
const otra = Buffer.alloc(32, 6).toString("base64");

describe("claveWhatsAppDesdeEnv", () => {
  it("usa WHATSAPP_TOKENS_KEY cuando está", () => {
    const k = claveWhatsAppDesdeEnv({ NODE_ENV: "production", WHATSAPP_TOKENS_KEY: buena });
    expect(Buffer.from(k).toString("base64")).toBe(buena);
  });

  it("en producción sin clave falla cerrado, aunque exista PAGOS_TOKENS_KEY (no se reutiliza)", () => {
    expect(() => claveWhatsAppDesdeEnv({ NODE_ENV: "production" })).toThrow(ClaveWhatsAppError);
    expect(() =>
      claveWhatsAppDesdeEnv({ NODE_ENV: "production", WHATSAPP_TOKENS_KEY: "  " }),
    ).toThrow(/WHATSAPP_TOKENS_KEY/);
    expect(() => claveWhatsAppDesdeEnv({ NODE_ENV: "production", PAGOS_TOKENS_KEY: otra })).toThrow(
      /WHATSAPP_TOKENS_KEY/,
    );
  });

  it("una clave mal formada falla en cualquier entorno (no cae a la de desarrollo)", () => {
    expect(() =>
      claveWhatsAppDesdeEnv({ NODE_ENV: "development", WHATSAPP_TOKENS_KEY: "corta" }),
    ).toThrow(ClaveWhatsAppError);
  });

  it("fuera de producción cae a una clave fija de desarrollo que funciona y no ignora PAGOS_TOKENS_KEY", () => {
    const k = claveWhatsAppDesdeEnv({ NODE_ENV: "development" });
    expect(descifrarToken(cifrarToken("x", k), k)).toBe("x");
    expect(Buffer.from(claveWhatsAppDesdeEnv({ PAGOS_TOKENS_KEY: otra }))).toEqual(Buffer.from(k));
  });
});
