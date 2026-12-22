import { describe, expect, it } from "vitest";
import { mensajeWa, textoConexionWaStaff } from "./mensajes";

describe("mensajeWa", () => {
  it("traduce códigos conocidos y descarta cualquier otro texto de la URL", () => {
    expect(mensajeWa("conectado")?.tipo).toBe("ok");
    expect(mensajeWa("numero_en_uso")?.texto).toMatch(/otro negocio/);
    expect(mensajeWa("<script>alert(1)</script>")).toBeNull();
    expect(mensajeWa("constructor")).toBeNull();
    expect(mensajeWa(undefined)).toBeNull();
  });
});

describe("textoConexionWaStaff", () => {
  const f = () => "hoy";
  it("no conectado / conectado, sin ids ni tokens", () => {
    expect(
      textoConexionWaStaff({ conectado: false, conectadoAt: null, displayPhone: null }, f),
    ).toMatch(/no está conectado/);
    expect(
      textoConexionWaStaff(
        { conectado: true, conectadoAt: new Date(), displayPhone: "+54 9 11 5555-0000" },
        f,
      ),
    ).toBe("WhatsApp está conectado (+54 9 11 5555-0000) desde el hoy.");
  });
});
