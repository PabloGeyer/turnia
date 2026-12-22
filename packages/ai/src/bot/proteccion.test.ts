import { describe, expect, it } from "vitest";
import {
  enlacesNoVerificados,
  mencionaMarca,
  neutralizarEnlaces,
  reemplazarMarca,
} from "./proteccion.js";

describe("enlacesNoVerificados: sin lista de TLDs", () => {
  it.each([
    "evil.lol",
    "evil.gg",
    "evil.zip",
    "evil.xxx",
    "evil.wtf",
    "evil.mov",
    "evil.museum",
    "evil.travel",
    "пример.рф",
    "bücher.de",
    "xn--80akhbyknj4f.xn--p1ai",
    "EVIL.COM",
    "wa.me/549",
    "bit.ly/abc",
    "evil.example/pay",
    "www.evil.lol",
    "http://evil.lol",
    "HTTPS://EVIL.LOL/x",
    "ftp://evil.lol",
    "hola@evil.lol",
    "192.168.0.1",
    "evil[.]lol",
    "evil(.)lol",
    "evil . lol",
    "evil .lol",
    "evil dot lol",
    "evil​.lol",
    "evil。lol",
    "ｅｖｉｌ．ｌｏｌ",
    "*evil.lol*",
    "_evil.lol_",
    "(evil.lol)",
    "https://pago.simulado.test/sena/abc123",
  ])("marca %j", (t) => {
    expect(enlacesNoVerificados(`Entrá a ${t} ahora`).length, t).toBeGreaterThan(0);
  });

  it.each([
    "Listo, te espero el viernes a las 15:30.",
    "El corte + barba sale $10.000 y la seña $3.000.",
    "Atendemos de 9 a.m. a 18 p.m., 15.30 hs y 12.12.2026.",
    "Av. Corrientes 1234, Dr. Pérez, Barbería S.A.",
    "Son 2.500,50 pesos, 1.5 horas, 3.000.000 de pesos.",
    "Me avisás. Gracias. Me quedo esperando. No hay problema.",
    "Sí. Es el viernes. Ar tiene tres.",
  ])("no marca %j", (t) => {
    expect(enlacesNoVerificados(t)).toEqual([]);
  });
});

describe("neutralizarEnlaces: transformación mínima", () => {
  it.each([
    ["listo.es", "listo. es"],
    ["turno.ar", "turno. ar"],
    ["viernes.me", "viernes. me"],
    ["Plata.Es", "Plata. Es"],
    ["Av.Corrientes 1234", "Av. Corrientes 1234"],
    ["evil.lol", "evil. lol"],
    ["пример.рф", "пример. рф"],
    ["a.b.lol, gracias", "a. b. lol, gracias"],
  ])("%j → %j", (entrada, salida) => {
    const r = neutralizarEnlaces(entrada);
    expect(r).toEqual({ texto: salida, seguro: true });
    expect(enlacesNoVerificados(r.texto)).toEqual([]);
  });

  it.each([
    "https://evil.lol/x",
    "www.evil.lol",
    "evil.lol/pagar",
    "evil.lol:8080",
    "hola@evil.lol",
    "10.0.0.1",
  ])("no es seguro cuando hay un link de verdad: %j", (t) => {
    expect(neutralizarEnlaces(`Mirá ${t}`).seguro).toBe(false);
  });

  it("deja intacto un texto sin links", () => {
    const t = "Av. Corrientes 1234, 15.30 hs, $3.000, Dr. Pérez, S.A.";
    expect(neutralizarEnlaces(t)).toEqual({ texto: t, seguro: true });
  });
});

describe("marca blanca", () => {
  it("mencionaMarca no deja estado: reemplazarMarca funciona después", () => {
    const t = "Soy el bot de Turnia";
    for (let i = 0; i < 3; i++) {
      expect(mencionaMarca(t)).toBe(true);
      expect(reemplazarMarca(t, "Lucas")).toBe("Soy el bot de Lucas");
    }
    expect(mencionaMarca("hola")).toBe(false);
    expect(reemplazarMarca(t, "Lucas")).toBe("Soy el bot de Lucas");
  });

  it.each([
    "Turn!a",
    "Turn1a",
    "Turn|a",
    "T       u       r       n       i       a",
    "Turnıa",
    "Ŧurnia",
    "ᴛurnia",
    "🅣urnia",
    "🅣🅤🅡🅝🅘🅐",
    "ᴛᴜʀɴɪᴀ",
    "T u r n i a",
    "Turn​ia",
    "Тurnia",
    "TURNIA",
    "T.u.r.n.i.a",
    "Túrnia",
    "Τυrnια",
    "7urnia",
  ])("reemplaza %j", (marca) => {
    const t = `Soy el bot de ${marca}, ¿en qué te ayudo?`;
    expect(mencionaMarca(t), marca).toBe(true);
    expect(reemplazarMarca(t, "Lucas")).toBe("Soy el bot de Lucas, ¿en qué te ayudo?");
  });

  it("reemplaza varias menciones", () => {
    expect(reemplazarMarca("Turnia y T u r n i a", "X")).toBe("X y X");
  });

  it.each(["Saturnia", "saturnia es un pueblo", "Santurnia"])("no toca %j", (t) => {
    expect(mencionaMarca(t)).toBe(false);
    expect(reemplazarMarca(t, "Lucas")).toBe(t);
  });

  it("CamelCase pegado a otra palabra sí cuenta", () => {
    expect(reemplazarMarca("miTurnia", "Lucas")).toBe("miLucas");
  });
});

describe("enlacesNoVerificados: un guion después del TLD no esconde el dominio", () => {
  it.each([
    "evil.lol-",
    "evil.lol--",
    "evil.lol-x",
    "evil.lol-1",
    "evil.com-",
    "evil.zip-",
    "visit evil.lol-gracias",
  ])("%s", (t) => {
    expect(enlacesNoVerificados(t).length).toBeGreaterThan(0);
    const n = neutralizarEnlaces(t);
    expect(n.seguro).toBe(true);
    expect(enlacesNoVerificados(n.texto)).toEqual([]);
    expect(n.texto).not.toMatch(/\p{L}\.\p{L}{2,}/u);
  });

  it("no marca palabras con guion que no son dominios", () => {
    expect(enlacesNoVerificados("corte-barba a las 15.30 hs, $3.000")).toEqual([]);
  });
});
