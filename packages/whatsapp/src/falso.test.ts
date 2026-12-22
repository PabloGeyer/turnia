import { describe, expect, it } from "vitest";
import { crearProveedorWhatsAppFalso } from "./falso.js";
import { ErrorWhatsApp } from "./tipos.js";

const base = { accessToken: "t", phoneNumberId: "1" };

describe("proveedor falso", () => {
  it("se declara falso y registra la outbox en orden", async () => {
    const wa = crearProveedorWhatsAppFalso();
    expect(wa.modo).toBe("falso");
    const a = await wa.enviarTexto({ ...base, para: "549", texto: "hola", responderA: "w0" });
    const b = await wa.enviarPlantilla({ ...base, para: "549", nombre: "recordatorio" });
    await wa.marcarLeido({ ...base, waMessageId: "w0" });
    expect(a.waMessageId).not.toBe(b.waMessageId);
    expect(wa.outbox.map((o) => o.tipo)).toEqual(["texto", "plantilla", "leido"]);
    expect(wa.outbox[0]).toMatchObject({
      texto: "hola",
      para: "549",
      responderA: "w0",
      waMessageId: a.waMessageId,
    });
    expect(wa.outbox[1]).toMatchObject({
      nombre: "recordatorio",
      idioma: "es_AR",
      componentes: [],
    });
  });

  it("entrantes guionados: encolar y tomar vacía", () => {
    const wa = crearProveedorWhatsAppFalso();
    const ev = {
      tipo: "mensaje",
      de: "549",
      waMessageId: "m",
      timestamp: new Date(0),
      tipoMensaje: "texto",
      texto: "x",
      phoneNumberId: "1",
    } as const;
    wa.encolarEntrante(ev);
    expect(wa.entrantes).toEqual([ev]);
    expect(wa.tomarEntrantes()).toEqual([ev]);
    expect(wa.entrantes).toEqual([]);
  });

  it("fallarCon lanza ErrorWhatsApp tipado, opcionalmente solo en ciertos métodos, y no deja rastro en la outbox", async () => {
    const wa = crearProveedorWhatsAppFalso();
    wa.fallarCon("fuera_de_ventana", ["enviarTexto"]);
    await expect(wa.enviarTexto({ ...base, para: "549", texto: "x" })).rejects.toMatchObject({
      codigo: "fuera_de_ventana",
    });
    expect(wa.outbox).toEqual([]);
    await wa.enviarPlantilla({ ...base, para: "549", nombre: "p" });
    wa.fallarCon(null);
    await wa.enviarTexto({ ...base, para: "549", texto: "x" });
    expect(wa.outbox).toHaveLength(2);
    wa.fallarCon("rate_limit");
    await expect(wa.marcarLeido({ ...base, waMessageId: "w" })).rejects.toBeInstanceOf(
      ErrorWhatsApp,
    );
  });

  it("descargarMedia respeta maxBytes y registra media", async () => {
    const wa = crearProveedorWhatsAppFalso();
    wa.registrarMedia("M", new Uint8Array(50), "audio/ogg");
    expect((await wa.descargarMedia({ accessToken: "t", mediaId: "M", maxBytes: 50 })).mime).toBe(
      "audio/ogg",
    );
    await expect(
      wa.descargarMedia({ accessToken: "t", mediaId: "M", maxBytes: 49 }),
    ).rejects.toMatchObject({ codigo: "media_demasiado_grande" });
    await expect(
      wa.descargarMedia({ accessToken: "t", mediaId: "X", maxBytes: 49 }),
    ).rejects.toMatchObject({ codigo: "respuesta_invalida" });
  });

  it("Embedded Signup simulado", async () => {
    const wa = crearProveedorWhatsAppFalso();
    expect((await wa.intercambiarCodigo({ code: "ok" })).accessToken).toMatch(/^falso-/);
    await expect(wa.intercambiarCodigo({ code: "invalido" })).rejects.toMatchObject({
      codigo: "token_invalido",
    });
    expect(await wa.obtenerNumeros({ accessToken: "t", wabaId: "1" })).toHaveLength(1);
    wa.definirNumeros([]);
    expect(await wa.obtenerNumeros({ accessToken: "t", wabaId: "1" })).toEqual([]);
    await wa.suscribirApp({ accessToken: "t", wabaId: "1" });
    await wa.registrarNumero({ accessToken: "t", phoneNumberId: "1", pin: "123456" });
  });
});
