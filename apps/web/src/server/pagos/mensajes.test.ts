import { describe, expect, it } from "vitest";
import {
  codigoErrorProveedor,
  etiquetaEstadoPago,
  etiquetaLinkPago,
  mascararMpUserId,
  mensajeMp,
} from "./mensajes";

describe("mensajes de Mercado Pago", () => {
  it("cada código conocido tiene mensaje en español y los desconocidos se ignoran", () => {
    for (const c of [
      "conectado",
      "desconectado",
      "cancelado",
      "estado",
      "solo_owner",
      "config",
      "error",
    ]) {
      expect(mensajeMp(c)?.texto.length).toBeGreaterThan(10);
    }
    expect(mensajeMp("conectado")?.tipo).toBe("ok");
    expect(mensajeMp("error")?.tipo).toBe("error");
    expect(mensajeMp("<script>alert(1)</script>")).toBeNull();
    expect(mensajeMp("toString")).toBeNull();
    expect(mensajeMp(undefined)).toBeNull();
  });

  it("mapea el error de MP a un código sin texto crudo", () => {
    expect(codigoErrorProveedor("access_denied")).toBe("cancelado");
    expect(codigoErrorProveedor("lo_que_sea")).toBe("error");
  });

  it("etiquetas de estado de pago", () => {
    expect(etiquetaEstadoPago("pendiente")).toBe("Pendiente de seña");
    expect(etiquetaEstadoPago("aprobado")).toBe("Seña pagada");
    expect(etiquetaEstadoPago("reembolso_pendiente")).toBe("Reembolso pendiente");
    expect(etiquetaEstadoPago("reembolsado")).toBe("Reembolsado");
    expect(etiquetaEstadoPago("otro")).toBe("Estado desconocido");
  });

  it("qué decir del link de pago de una seña (S1, S5)", () => {
    expect(
      etiquetaLinkPago({ estado: "pendiente", link: "https://mp.example/x", linkError: null }),
    ).toBe("Link de pago");
    expect(etiquetaLinkPago({ estado: "pendiente", link: null, linkError: null })).toBe(
      "Creando el link de pago…",
    );
    expect(
      etiquetaLinkPago({ estado: "pendiente", link: null, linkError: "mp_no_conectado" }),
    ).toBe("Mercado Pago no conectado");
    expect(etiquetaLinkPago({ estado: "pendiente", link: null, linkError: "mp_red" })).toBe(
      "No pudimos crear el link de pago",
    );
    // Un pago que ya no espera la seña no muestra link.
    expect(
      etiquetaLinkPago({ estado: "aprobado", link: "https://mp.example/x", linkError: null }),
    ).toBe("");
    expect(etiquetaLinkPago({ estado: "rechazado", link: null, linkError: null })).toBe("");
  });

  it("enmascara el id de MP dejando solo los últimos 4", () => {
    expect(mascararMpUserId("123456789")).toBe("••••6789");
    expect(mascararMpUserId("abc")).toBe("••••");
  });
});
