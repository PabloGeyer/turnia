import { describe, expect, it } from "vitest";
import { cuerpoWebhookDe } from "./falso.js";
import { ErrorWhatsApp, type EventoWhatsApp } from "./tipos.js";
import { parsearWebhook } from "./webhook.js";

const metadata = { display_phone_number: "5491100000000", phone_number_id: "PNID1" };
const sobre = (value: unknown, field = "messages") => ({
  object: "whatsapp_business_account",
  entry: [{ id: "WABA", changes: [{ field, value }] }],
});

describe("parsearWebhook", () => {
  it("mensaje de texto con nombre de perfil", () => {
    const ev = parsearWebhook(
      sobre({
        messaging_product: "whatsapp",
        metadata,
        contacts: [{ profile: { name: "Ana" }, wa_id: "5491155556666" }],
        messages: [
          {
            from: "5491155556666",
            id: "wamid.1",
            timestamp: "1700000000",
            type: "text",
            text: { body: "hola!" },
          },
        ],
      }),
    );
    expect(ev).toEqual([
      {
        tipo: "mensaje",
        de: "5491155556666",
        waMessageId: "wamid.1",
        timestamp: new Date(1700000000 * 1000),
        tipoMensaje: "texto",
        texto: "hola!",
        nombrePerfil: "Ana",
        phoneNumberId: "PNID1",
      },
    ]);
  });

  it("audio con mediaId y mime", () => {
    const ev = parsearWebhook(
      sobre({
        metadata,
        messages: [
          {
            from: "549",
            id: "wamid.2",
            timestamp: "1700000001",
            type: "audio",
            audio: { id: "MEDIA1", mime_type: "audio/ogg; codecs=opus", voice: true },
          },
        ],
      }),
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      tipoMensaje: "audio",
      mediaId: "MEDIA1",
      mime: "audio/ogg; codecs=opus",
      phoneNumberId: "PNID1",
    });
    expect(ev[0]).not.toHaveProperty("texto");
    expect(ev[0]).not.toHaveProperty("nombrePerfil");
  });

  it("tipos desconocidos (imagen, sticker, ubicación) → otros sin contenido", () => {
    const ev = parsearWebhook(
      sobre({
        metadata,
        messages: [
          { from: "549", id: "a", timestamp: "1", type: "image", image: { id: "I" } },
          { from: "549", id: "b", timestamp: "2", type: "sticker" },
          { from: "549", id: "c", timestamp: "3", type: "tipo_futuro_raro" },
        ],
      }),
    );
    expect(ev.map((e) => (e.tipo === "mensaje" ? e.tipoMensaje : "x"))).toEqual([
      "otros",
      "otros",
      "otros",
    ]);
    expect(ev[0]).not.toHaveProperty("mediaId");
  });

  it("estados: enviado/entregado/leído y fallido con error", () => {
    const ev = parsearWebhook(
      sobre({
        metadata,
        statuses: [
          { id: "w1", status: "sent", timestamp: "1700000010", recipient_id: "549" },
          { id: "w2", status: "delivered", timestamp: "1700000011" },
          { id: "w3", status: "read" },
          {
            id: "w4",
            status: "failed",
            timestamp: "1700000012",
            errors: [{ code: 131047, title: "Re-engagement message", message: "m" }],
          },
          { id: "w5", status: "deleted" },
        ],
      }),
    );
    expect(ev).toEqual([
      {
        tipo: "estado",
        waMessageId: "w1",
        estado: "enviado",
        phoneNumberId: "PNID1",
        timestamp: new Date(1700000010000),
      },
      {
        tipo: "estado",
        waMessageId: "w2",
        estado: "entregado",
        phoneNumberId: "PNID1",
        timestamp: new Date(1700000011000),
      },
      { tipo: "estado", waMessageId: "w3", estado: "leido", phoneNumberId: "PNID1" },
      {
        tipo: "estado",
        waMessageId: "w4",
        estado: "fallido",
        phoneNumberId: "PNID1",
        timestamp: new Date(1700000012000),
        error: { codigo: 131047, titulo: "Re-engagement message" },
      },
    ]);
  });

  it("ignora campos que no son messages y mensajes mal formados sin romper el lote", () => {
    expect(parsearWebhook(sobre({ metadata }, "account_update"))).toEqual([]);
    const ev = parsearWebhook(
      sobre({
        metadata,
        messages: [
          { id: "sin-from", timestamp: "1", type: "text" },
          { from: "549", id: "ok", timestamp: "5", type: "text", text: { body: "x" } },
          "basura",
          null,
        ],
      }),
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ waMessageId: "ok" });
  });

  it("texto sin objeto text se trata como otros", () => {
    const ev = parsearWebhook(
      sobre({ metadata, messages: [{ from: "549", id: "t", timestamp: "1", type: "text" }] }),
    );
    expect(ev[0]).toMatchObject({ tipoMensaje: "otros" });
  });

  it.each([
    ["null", null],
    ["string", "hola"],
    ["objeto vacío", {}],
    ["object equivocado", { object: "page", entry: [] }],
    ["sin entry", { object: "whatsapp_business_account" }],
    ["entry no es arreglo", { object: "whatsapp_business_account", entry: {} }],
  ])("sobre malformado (%s) → respuesta_invalida", (_n, body) => {
    try {
      parsearWebhook(body);
      throw new Error("no falló");
    } catch (e) {
      expect(e).toBeInstanceOf(ErrorWhatsApp);
      expect((e as ErrorWhatsApp).codigo).toBe("respuesta_invalida");
    }
  });

  it("value sin metadata.phone_number_id se ignora", () => {
    expect(
      parsearWebhook(
        sobre({
          messages: [{ from: "1", id: "i", timestamp: "1", type: "text", text: { body: "x" } }],
        }),
      ),
    ).toEqual([]);
  });

  it("sobre válido sin cambios → []", () => {
    expect(parsearWebhook({ object: "whatsapp_business_account", entry: [] })).toEqual([]);
    expect(parsearWebhook({ object: "whatsapp_business_account", entry: [{ id: "w" }] })).toEqual(
      [],
    );
  });

  it("round-trip con cuerpoWebhookDe", () => {
    const eventos: EventoWhatsApp[] = [
      {
        tipo: "mensaje",
        de: "549",
        waMessageId: "m1",
        timestamp: new Date(1700000000000),
        tipoMensaje: "texto",
        texto: "hola",
        nombrePerfil: "Ana",
        phoneNumberId: "P",
      },
      {
        tipo: "mensaje",
        de: "549",
        waMessageId: "m2",
        timestamp: new Date(1700000001000),
        tipoMensaje: "audio",
        mediaId: "M",
        mime: "audio/ogg",
        phoneNumberId: "P",
      },
      {
        tipo: "estado",
        waMessageId: "m3",
        estado: "fallido",
        phoneNumberId: "P",
        timestamp: new Date(1700000002000),
        error: { codigo: 131047, titulo: "t" },
      },
    ];
    for (const e of eventos) expect(parsearWebhook(cuerpoWebhookDe(e))).toEqual([e]);
  });

  it("un entry mal formado no rompe el lote: se saltea y se conservan los buenos", () => {
    const bueno = {
      id: "WABA",
      changes: [
        {
          field: "messages",
          value: {
            metadata,
            messages: [
              {
                from: "5491155556666",
                id: "wamid.ok",
                timestamp: "1700000000",
                type: "text",
                text: { body: "hola" },
              },
            ],
          },
        },
      ],
    };
    for (const malo of [
      { id: "W", changes: "bad" },
      { id: "W", changes: null },
      { id: "W", changes: { field: "messages" } },
      null,
      "texto",
      42,
      [],
    ]) {
      const ev = parsearWebhook({
        object: "whatsapp_business_account",
        entry: [malo, bueno, malo],
      });
      expect(ev, JSON.stringify(malo)).toHaveLength(1);
      expect(ev[0]).toMatchObject({ waMessageId: "wamid.ok" });
    }
  });

  it("entry que no es un array sigue siendo respuesta_invalida", () => {
    expect(() => parsearWebhook({ object: "whatsapp_business_account", entry: "x" })).toThrow(
      ErrorWhatsApp,
    );
  });
});
