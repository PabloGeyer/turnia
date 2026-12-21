import { describe, expect, it } from "vitest";
import { origenesPermitidos, origenPermitido } from "./origen";

describe("origenesPermitidos", () => {
  it("usa BETTER_AUTH_URL (o localhost:3000) y BETTER_AUTH_TRUSTED_ORIGINS, normalizados", () => {
    expect(origenesPermitidos({})).toEqual(["http://localhost:3000"]);
    expect(
      origenesPermitidos({
        BETTER_AUTH_URL: "https://turnia.app/panel",
        BETTER_AUTH_TRUSTED_ORIGINS: "https://www.turnia.app, no-es-url ,http://localhost:3001/",
      }),
    ).toEqual(["https://turnia.app", "https://www.turnia.app", "http://localhost:3001"]);
  });
});

describe("origenPermitido (esquema + host + puerto)", () => {
  const permitidos = ["https://turnia.app", "http://localhost:3000"];
  it("acepta un origen configurado", () => {
    expect(origenPermitido("https://turnia.app", permitidos)).toBe(true);
    expect(origenPermitido("http://localhost:3000", permitidos)).toBe(true);
  });
  it("rechaza esquema, puerto, subdominio y basura distintos o ausentes", () => {
    expect(origenPermitido("http://turnia.app", permitidos)).toBe(false);
    expect(origenPermitido("https://turnia.app:8443", permitidos)).toBe(false);
    expect(origenPermitido("http://localhost:3001", permitidos)).toBe(false);
    expect(origenPermitido("https://turnia.app.evil.com", permitidos)).toBe(false);
    expect(origenPermitido("null", permitidos)).toBe(false);
    expect(origenPermitido("no es url", permitidos)).toBe(false);
    expect(origenPermitido(null, permitidos)).toBe(false);
  });
});
