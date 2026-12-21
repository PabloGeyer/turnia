import { describe, expect, it } from "vitest";
import { codigoErrorProveedor, etiquetaEstadoPago, mascararMpUserId, mensajeMp } from "./mensajes";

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

  it("enmascara el id de MP dejando solo los últimos 4", () => {
    expect(mascararMpUserId("123456789")).toBe("••••6789");
    expect(mascararMpUserId("abc")).toBe("••••");
  });
});
