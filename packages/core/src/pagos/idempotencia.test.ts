import { describe, expect, it } from "vitest";
import { claveIdempotencia } from "./idempotencia.js";

describe("claveIdempotencia", () => {
  it("estable y determinística", () => {
    expect(claveIdempotencia("mercadopago", "payment", "123")).toBe("mercadopago:payment:123");
    expect(claveIdempotencia("mercadopago", "payment", "123")).toBe(
      claveIdempotencia("mercadopago", "payment", "123"),
    );
  });
  it("distingue proveedor, tipo e id (sin colisiones por separador)", () => {
    expect(claveIdempotencia("mercadopago", "payment", "1")).not.toBe(
      claveIdempotencia("mercadopago", "payment", "2"),
    );
    expect(claveIdempotencia("a", "b:c", "d")).not.toBe(claveIdempotencia("a:b", "c", "d"));
  });
  it("rechaza partes vacías", () => {
    expect(() => claveIdempotencia("", "payment", "1")).toThrow();
    expect(() => claveIdempotencia("mercadopago", "payment", " ")).toThrow();
  });
});
