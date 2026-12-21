import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verificarFirmaMP } from "./firma-mp.js";

// Esquema: https://www.mercadopago.com.ar/developers/es/docs/your-integrations/notifications/webhooks
const secreto = "secreto-de-prueba";
const ts = 1_742_505_638_683;
const dataId = "ABC123xyz";
const requestId = "req-1234";

function firmar(manifest: string, s = secreto): string {
  return createHmac("sha256", s).update(manifest).digest("hex");
}
const manifestOk = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
const header = (v1: string, t: number | string = ts) => `ts=${t},v1=${v1}`;
const base = {
  xSignature: header(firmar(manifestOk)),
  xRequestId: requestId,
  dataId,
  secreto,
  ahora: ts,
};

describe("verificarFirmaMP", () => {
  it("firma válida (data.id alfanumérico se pasa a minúsculas)", () => {
    expect(verificarFirmaMP(base)).toEqual({ ok: true, ts });
  });
  it("omite las partes ausentes del manifest", () => {
    const sinReq = `id:${dataId.toLowerCase()};ts:${ts};`;
    expect(
      verificarFirmaMP({ ...base, xRequestId: undefined, xSignature: header(firmar(sinReq)) }).ok,
    ).toBe(true);
    const sinId = `request-id:${requestId};ts:${ts};`;
    expect(
      verificarFirmaMP({ ...base, dataId: undefined, xSignature: header(firmar(sinId)) }).ok,
    ).toBe(true);
  });
  it("secreto incorrecto", () => {
    expect(verificarFirmaMP({ ...base, secreto: "otro" })).toEqual({
      ok: false,
      motivo: "firma_invalida",
    });
  });
  it("id, request-id o ts modificados", () => {
    expect(verificarFirmaMP({ ...base, dataId: "OTRO" })).toEqual({
      ok: false,
      motivo: "firma_invalida",
    });
    expect(verificarFirmaMP({ ...base, xRequestId: "req-9" })).toEqual({
      ok: false,
      motivo: "firma_invalida",
    });
    expect(verificarFirmaMP({ ...base, xSignature: header(firmar(manifestOk), ts + 1) })).toEqual({
      ok: false,
      motivo: "firma_invalida",
    });
  });
  it("header ausente, malformado o sin v1/ts", () => {
    expect(verificarFirmaMP({ ...base, xSignature: undefined })).toEqual({
      ok: false,
      motivo: "header_ausente",
    });
    expect(verificarFirmaMP({ ...base, xSignature: "" })).toEqual({
      ok: false,
      motivo: "header_ausente",
    });
    expect(verificarFirmaMP({ ...base, xSignature: "basura" })).toEqual({
      ok: false,
      motivo: "header_malformado",
    });
    expect(verificarFirmaMP({ ...base, xSignature: `ts=${ts}` })).toEqual({
      ok: false,
      motivo: "header_malformado",
    });
    expect(verificarFirmaMP({ ...base, xSignature: `v1=${firmar(manifestOk)}` })).toEqual({
      ok: false,
      motivo: "header_malformado",
    });
    expect(verificarFirmaMP({ ...base, xSignature: `ts=abc,v1=${firmar(manifestOk)}` })).toEqual({
      ok: false,
      motivo: "header_malformado",
    });
  });
  it("v1 no hex o de largo incorrecto → firma inválida sin lanzar", () => {
    expect(verificarFirmaMP({ ...base, xSignature: header("zz") })).toEqual({
      ok: false,
      motivo: "firma_invalida",
    });
    expect(verificarFirmaMP({ ...base, xSignature: header("é".repeat(64)) })).toEqual({
      ok: false,
      motivo: "firma_invalida",
    });
  });
  it("secreto vacío → rechaza", () => {
    expect(verificarFirmaMP({ ...base, secreto: "" })).toEqual({
      ok: false,
      motivo: "secreto_ausente",
    });
  });
  it("ts viejo: tolerancia de 300 s inclusive; 1 ms más → rechaza (replay)", () => {
    expect(verificarFirmaMP({ ...base, ahora: ts + 300_000 }).ok).toBe(true);
    expect(verificarFirmaMP({ ...base, ahora: ts + 300_001 })).toEqual({
      ok: false,
      motivo: "ts_fuera_de_tolerancia",
    });
  });
  it("ts futuro más allá de la tolerancia → rechaza", () => {
    expect(verificarFirmaMP({ ...base, ahora: ts - 300_000 }).ok).toBe(true);
    expect(verificarFirmaMP({ ...base, ahora: ts - 300_001 })).toEqual({
      ok: false,
      motivo: "ts_fuera_de_tolerancia",
    });
  });
  it("tolerancia configurable", () => {
    expect(verificarFirmaMP({ ...base, ahora: ts + 11_000, toleranciaSeg: 10 }).ok).toBe(false);
  });
  it("nunca lanza con entrada hostil", () => {
    expect(() =>
      verificarFirmaMP({
        ...base,
        xSignature: "ts=1,v1=,ts=,,=,",
        dataId: "\u0000".repeat(10_000),
      }),
    ).not.toThrow();
  });
  it("ts en segundos y en milisegundos verifican igual (se normaliza a ms)", () => {
    const tsSeg = 1_742_505_638;
    const manifestSeg = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${tsSeg};`;
    const enSegundos = {
      ...base,
      xSignature: header(firmar(manifestSeg), tsSeg),
      ahora: tsSeg * 1000,
    };
    expect(verificarFirmaMP(enSegundos)).toEqual({ ok: true, ts: tsSeg * 1000 });
    expect(verificarFirmaMP(base)).toEqual({ ok: true, ts: ts });
    // Mismo instante, ambas unidades: la tolerancia se mide en ms reales.
    expect(verificarFirmaMP({ ...enSegundos, ahora: tsSeg * 1000 + 300_001 })).toEqual({
      ok: false,
      motivo: "ts_fuera_de_tolerancia",
    });
  });
  it("dataId o xRequestId que no son string (JSON hostil) nunca lanzan y no verifican", () => {
    const hostiles: unknown[] = [123, {}, [], ["a"], true, Symbol("x"), 10n, () => 1];
    for (const valor of hostiles) {
      for (const campo of ["dataId", "xRequestId"] as const) {
        const entrada = { ...base, [campo]: valor } as unknown as Parameters<
          typeof verificarFirmaMP
        >[0];
        let r: ReturnType<typeof verificarFirmaMP> | undefined;
        expect(() => {
          r = verificarFirmaMP(entrada);
        }).not.toThrow();
        // Se tratan como ausentes: la firma de la entrada completa ya no coincide.
        expect(r).toEqual({ ok: false, motivo: "firma_invalida" });
      }
    }
  });
});
