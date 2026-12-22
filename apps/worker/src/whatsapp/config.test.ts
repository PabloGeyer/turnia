import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  getBotDatabaseUrl,
  getBotIaTimeoutMs,
  getLimitesBot,
  getPlantillasWa,
  getWaAppSecret,
  getWaAudioMaxBytes,
  getWaVerifyToken,
  getWhatsappTokensKey,
} from "../config.js";

// Fase 5 · T5: configuración de WhatsApp. Lo secreto es obligatorio en producción y falla cerrado.

const PROD = { NODE_ENV: "production" };
const clave = () => randomBytes(32).toString("base64");

describe("secretos del webhook", () => {
  it("WA_APP_SECRET: obligatorio en producción; fuera de producción puede faltar", () => {
    expect(() => getWaAppSecret(PROD)).toThrow("WA_APP_SECRET must be set in production");
    expect(getWaAppSecret({})).toBeUndefined();
    expect(getWaAppSecret({ WA_APP_SECRET: " abc " })).toBe("abc");
    expect(getWaAppSecret({ ...PROD, WA_APP_SECRET: "abc" })).toBe("abc");
    expect(() => getWaAppSecret({ ...PROD, WA_APP_SECRET: "   " })).toThrow();
  });

  it("WA_VERIFY_TOKEN: obligatorio en producción", () => {
    expect(() => getWaVerifyToken(PROD)).toThrow("WA_VERIFY_TOKEN must be set in production");
    expect(getWaVerifyToken({})).toBeUndefined();
    expect(getWaVerifyToken({ ...PROD, WA_VERIFY_TOKEN: "v" })).toBe("v");
  });
});

describe("WHATSAPP_TOKENS_KEY (clave propia, distinta de PAGOS_TOKENS_KEY)", () => {
  it("obligatoria en producción; sin ella, fuera de producción, el módulo queda apagado", () => {
    expect(() => getWhatsappTokensKey(PROD)).toThrow(
      "WHATSAPP_TOKENS_KEY must be set in production",
    );
    expect(getWhatsappTokensKey({})).toBeUndefined();
  });

  it("acepta 32 bytes en base64 y rechaza lo demás sin repetir el valor", () => {
    const k = clave();
    expect(getWhatsappTokensKey({ WHATSAPP_TOKENS_KEY: k })?.length).toBe(32);
    expect(() => getWhatsappTokensKey({ WHATSAPP_TOKENS_KEY: "corta" })).toThrow(
      /WHATSAPP_TOKENS_KEY debe ser una clave de 32 bytes/,
    );
  });

  it("no se confunde con PAGOS_TOKENS_KEY", () => {
    expect(getWhatsappTokensKey({ PAGOS_TOKENS_KEY: clave() })).toBeUndefined();
  });
});

describe("BOT_DATABASE_URL", () => {
  it("obligatoria en producción; en desarrollo cae a DATABASE_URL o al local", () => {
    expect(() => getBotDatabaseUrl(PROD)).toThrow("BOT_DATABASE_URL must be set in production");
    expect(getBotDatabaseUrl({ DATABASE_URL: "postgres://x" })).toBe("postgres://x");
    expect(
      getBotDatabaseUrl({ BOT_DATABASE_URL: "postgres://b", DATABASE_URL: "postgres://x" }),
    ).toBe("postgres://b");
    expect(getBotDatabaseUrl({})).toContain("localhost");
  });
});

describe("audio, plantillas y límites", () => {
  it("WA_AUDIO_MAX_BYTES: por defecto 4 MiB, con tope", () => {
    expect(getWaAudioMaxBytes({})).toBe(4 * 1024 * 1024);
    expect(getWaAudioMaxBytes({ WA_AUDIO_MAX_BYTES: "2048" })).toBe(2048);
    for (const v of ["10", "abc", "-1", "99999999999"]) {
      expect(() => getWaAudioMaxBytes({ WA_AUDIO_MAX_BYTES: v }), v).toThrow();
    }
  });

  it("plantillas: sin nombre no hay plantilla; con nombre inválido falla; el idioma por defecto es es_AR", () => {
    expect(getPlantillasWa({})).toEqual({ idioma: "es_AR" });
    expect(
      getPlantillasWa({
        WA_TEMPLATE_LINK_SENA: "link_sena",
        WA_TEMPLATE_TURNO_CONFIRMADO: "turno_confirmado",
        WA_TEMPLATE_IDIOMA: "es",
      }),
    ).toEqual({ idioma: "es", linkSena: "link_sena", turnoConfirmado: "turno_confirmado" });
    expect(() => getPlantillasWa({ WA_TEMPLATE_LINK_SENA: "Link Seña!" })).toThrow();
    expect(() => getPlantillasWa({ WA_TEMPLATE_IDIOMA: "español" })).toThrow();
  });

  it("límites del bot: por defecto 20 por conversación y 300 por negocio por hora", () => {
    expect(getLimitesBot({})).toEqual({ porConversacionHora: 20, porNegocioHora: 300 });
    expect(getLimitesBot({ BOT_MAX_TURNOS_HORA_CONVERSACION: "5" }).porConversacionHora).toBe(5);
    expect(() => getLimitesBot({ BOT_MAX_TURNOS_HORA_NEGOCIO: "0" })).toThrow();
  });
});

describe("BOT_IA_TIMEOUT_MS", () => {
  it("por defecto 60 s; acepta entre 1 s y 10 min", () => {
    expect(getBotIaTimeoutMs({})).toBe(60_000);
    expect(getBotIaTimeoutMs({ BOT_IA_TIMEOUT_MS: "5000" })).toBe(5000);
    for (const v of ["10", "abc", "-5", "9999999"]) {
      expect(() => getBotIaTimeoutMs({ BOT_IA_TIMEOUT_MS: v }), v).toThrow();
    }
  });
});
