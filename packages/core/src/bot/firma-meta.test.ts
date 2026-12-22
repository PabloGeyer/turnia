import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verificarFirmaMeta } from "./firma-meta.js";

// https://developers.facebook.com/docs/graph-api/webhooks/getting-started#validate-payloads
const secretoApp = "secreto-de-la-app";
const cuerpo = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1" }] });
const firmar = (c: string | Uint8Array, s = secretoApp) =>
  createHmac("sha256", s).update(c).digest("hex");

describe("verificarFirmaMeta", () => {
  it("firma válida sobre texto", () => {
    expect(
      verificarFirmaMeta({
        firmaHeader: `sha256=${firmar(cuerpo)}`,
        cuerpoCrudo: cuerpo,
        secretoApp,
      }),
    ).toEqual({ ok: true });
  });

  it("firma válida sobre los bytes crudos (UTF-8 multibyte)", () => {
    const bytes = new TextEncoder().encode('{"text":"¡Hola! 👋 ñandú"}');
    expect(
      verificarFirmaMeta({
        firmaHeader: `sha256=${firmar(bytes)}`,
        cuerpoCrudo: bytes,
        secretoApp,
      }),
    ).toEqual({ ok: true });
  });

  it("hex en mayúsculas también válido", () => {
    expect(
      verificarFirmaMeta({
        firmaHeader: `sha256=${firmar(cuerpo).toUpperCase()}`,
        cuerpoCrudo: cuerpo,
        secretoApp,
      }),
    ).toEqual({ ok: true });
  });

  it("un cuerpo re-serializado (otros bytes) no verifica", () => {
    const reserializado = JSON.stringify(JSON.parse(cuerpo), null, 2);
    expect(
      verificarFirmaMeta({
        firmaHeader: `sha256=${firmar(cuerpo)}`,
        cuerpoCrudo: reserializado,
        secretoApp,
      }),
    ).toEqual({ ok: false, motivo: "firma_invalida" });
  });

  it("secreto equivocado", () => {
    expect(
      verificarFirmaMeta({
        firmaHeader: `sha256=${firmar(cuerpo, "otro")}`,
        cuerpoCrudo: cuerpo,
        secretoApp,
      }),
    ).toEqual({ ok: false, motivo: "firma_invalida" });
  });

  it("header ausente", () => {
    for (const h of [undefined, null, "", "   "]) {
      expect(
        verificarFirmaMeta({ firmaHeader: h as never, cuerpoCrudo: cuerpo, secretoApp }),
      ).toEqual({ ok: false, motivo: "header_ausente" });
    }
  });

  it("header malformado: sin prefijo, otro algoritmo, largo incorrecto, no hex", () => {
    const f = firmar(cuerpo);
    const malos = [
      f,
      `sha1=${f}`,
      `sha256=${f.slice(0, 62)}`,
      `sha256=${f}00`,
      `sha256=${"z".repeat(64)}`,
      "sha256=",
      `sha256=${f}\n`,
    ];
    for (const h of malos) {
      expect(verificarFirmaMeta({ firmaHeader: h, cuerpoCrudo: cuerpo, secretoApp })).toEqual({
        ok: false,
        motivo: "header_malformado",
      });
    }
  });

  it("secreto ausente", () => {
    expect(
      verificarFirmaMeta({
        firmaHeader: `sha256=${firmar(cuerpo)}`,
        cuerpoCrudo: cuerpo,
        secretoApp: "",
      }),
    ).toEqual({ ok: false, motivo: "secreto_ausente" });
  });

  it("nunca lanza con entrada hostil", () => {
    const hostiles: unknown[] = [123, {}, [], "sha256=\u0000", "x".repeat(100_000)];
    for (const h of hostiles) {
      const r = () =>
        verificarFirmaMeta({ firmaHeader: h as never, cuerpoCrudo: cuerpo, secretoApp });
      expect(r).not.toThrow();
      expect(r().ok).toBe(false);
    }
    const sinCuerpo = () =>
      verificarFirmaMeta({
        firmaHeader: `sha256=${firmar(cuerpo)}`,
        cuerpoCrudo: null as never,
        secretoApp,
      });
    expect(sinCuerpo).not.toThrow();
    expect(sinCuerpo().ok).toBe(false);
  });
});
