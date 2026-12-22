import { describe, expect, it } from "vitest";
import { normalizarTelefonoAR } from "./telefono.js";

const OK = "+5491155550000";
const ok = (v: string) => expect(normalizarTelefonoAR(v)).toEqual({ ok: true, e164: OK });
const mal = (v: unknown) =>
  expect(normalizarTelefonoAR(v as string)).toEqual({ ok: false, motivo: "telefono_invalido" });

describe("normalizarTelefonoAR", () => {
  it("+54 9 11 5555-0000", () => ok("+54 9 11 5555-0000"));
  it("011 15 5555-0000 (formato local con 0 y 15)", () => ok("011 15 5555-0000"));
  it("11 15 5555-0000 (sin el 0)", () => ok("11 15 5555-0000"));
  it("5491155550000 (wa_id de WhatsApp)", () => ok("5491155550000"));
  it("+5491155550000 (ya normalizado)", () => ok("+5491155550000"));
  it("1155550000 (10 dígitos nacionales)", () => ok("1155550000"));
  it("011 5555-0000 (0 + área + número)", () => ok("011 5555-0000"));
  it("541155550000 (wa_id sin el 9 histórico)", () => ok("541155550000"));
  it("+54 (11) 5555.0000", () => ok("+54 (11) 5555.0000"));
  it("código de área de 3 y 4 dígitos", () => {
    expect(normalizarTelefonoAR("0221 15 555-5555")).toEqual({ ok: true, e164: "+5492215555555" });
    expect(normalizarTelefonoAR("02901 15 55-5555")).toEqual({ ok: true, e164: "+5492901555555" });
    expect(normalizarTelefonoAR("+54 9 351 555 5555")).toEqual({
      ok: true,
      e164: "+5493515555555",
    });
  });
  it("rechaza vacío, letras y símbolos raros", () => {
    mal("");
    mal("   ");
    mal("hola");
    mal("+54 9 11 5555-000a");
    mal("11;5555-0000");
    mal(null);
    mal(42);
  });
  it("rechaza largos incorrectos", () => {
    mal("5555-0000");
    mal("+54 9 11 5555-00001");
    mal("54911555500");
  });
  it("rechaza otros países", () => {
    mal("+1 415 555 2671");
    mal("+598 99 123 456");
  });
  it("rechaza áreas que empiezan con 0 o 1 (salvo 11)", () => {
    mal("0000 15 5555-0000");
    mal("+54 9 01 5555-0000");
    mal("+54 9 13 5555-0000");
  });
});
