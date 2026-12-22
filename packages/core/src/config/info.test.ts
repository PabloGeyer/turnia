import { describe, expect, it } from "vitest";
import { diffConfig } from "./diff.js";
import { configEjemplo } from "./fixtures.js";
import {
  type ConfigNegocio,
  ConfigNegocioSchema,
  configVacia,
  infoDe,
  infoVacia,
} from "./schema.js";

const parsear = (info: unknown) => ConfigNegocioSchema.safeParse({ ...configEjemplo(), info });
const mensajes = (info: unknown) => {
  const r = parsear(info);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};
const conInfo = (info: ConfigNegocio["info"]): ConfigNegocio => ({ ...configEjemplo(), info });

describe("info del negocio (S8)", () => {
  it("una config sin `info` (anterior a la Fase 5) sigue siendo válida y se lee como vacía", () => {
    expect(ConfigNegocioSchema.safeParse(configEjemplo()).success).toBe(true);
    expect(infoDe(configEjemplo())).toEqual(infoVacia());
    expect(infoVacia()).toEqual({ mediosDePago: [], datosUtiles: [] });
  });

  it("configVacia no trae `info` (db la compara con lo leído) pero se lee como vacía", () => {
    expect(configVacia().info).toBeUndefined();
    expect(infoDe(configVacia())).toEqual(infoVacia());
    expect(ConfigNegocioSchema.safeParse(configVacia()).success).toBe(true);
  });

  it("acepta dirección, cómo llegar, medios de pago y datos útiles", () => {
    const r = parsear({
      direccion: "Av. Corrientes 1234, CABA",
      comoLlegar: "A una cuadra del subte B",
      mediosDePago: ["efectivo", "mercadopago", "otro"],
      otroMedioDePago: "Cuenta DNI",
      datosUtiles: [{ pregunta: "¿Tienen wifi?", respuesta: "Sí, pedí la clave." }],
    });
    expect(r.success).toBe(true);
  });

  it("defaultea mediosDePago y datosUtiles dentro de info", () => {
    const r = parsear({ direccion: "Calle 1" });
    expect(r.success && r.data.info).toEqual({
      direccion: "Calle 1",
      mediosDePago: [],
      datosUtiles: [],
    });
  });

  it("rechaza campos desconocidos", () => {
    expect(mensajes({ telefono: "1" })).toEqual(["Campos desconocidos: «telefono»"]);
  });

  it("medio de pago fuera de la lista cerrada", () => {
    expect(mensajes({ mediosDePago: ["bitcoin"] })).toEqual([
      "Los medios de pago deben ser: efectivo, debito, credito, transferencia, mercadopago u otro",
    ]);
  });

  it("medios de pago repetidos", () => {
    expect(mensajes({ mediosDePago: ["efectivo", "efectivo"] })).toEqual([
      "El medio de pago «efectivo» está repetido",
    ]);
  });

  it("«otro» exige texto, y el texto exige «otro»", () => {
    expect(mensajes({ mediosDePago: ["otro"] })).toEqual([
      "Si el medio de pago es «otro», indicá cuál en «otroMedioDePago»",
    ]);
    expect(mensajes({ mediosDePago: ["efectivo"], otroMedioDePago: "Cuenta DNI" })).toEqual([
      "«otroMedioDePago» solo se usa si entre los medios de pago está «otro»",
    ]);
  });

  it("límites de texto: dirección 200, cómo llegar 500, otro 80, pregunta 200, respuesta 1000", () => {
    expect(parsear({ direccion: "a".repeat(200) }).success).toBe(true);
    expect(mensajes({ direccion: "a".repeat(201) })).toEqual([
      "La dirección no puede superar los 200 caracteres",
    ]);
    expect(parsear({ comoLlegar: "a".repeat(500) }).success).toBe(true);
    expect(mensajes({ comoLlegar: "a".repeat(501) })).toEqual([
      "«Cómo llegar» no puede superar los 500 caracteres",
    ]);
    expect(mensajes({ mediosDePago: ["otro"], otroMedioDePago: "a".repeat(81) })).toEqual([
      "El otro medio de pago no puede superar los 80 caracteres",
    ]);
    const dato = (pregunta: string, respuesta: string) => ({
      datosUtiles: [{ pregunta, respuesta }],
    });
    expect(parsear(dato("a".repeat(200), "b".repeat(1000))).success).toBe(true);
    expect(mensajes(dato("a".repeat(201), "b"))).toEqual([
      "La pregunta no puede superar los 200 caracteres",
    ]);
    expect(mensajes(dato("a", "b".repeat(1001)))).toEqual([
      "La respuesta no puede superar los 1000 caracteres",
    ]);
  });

  it("pregunta y respuesta no pueden estar vacías", () => {
    expect(mensajes({ datosUtiles: [{ pregunta: " ", respuesta: "x" }] })).toEqual([
      "El dato útil necesita una pregunta",
    ]);
    expect(mensajes({ datosUtiles: [{ pregunta: "x", respuesta: "" }] })).toEqual([
      "El dato útil necesita una respuesta",
    ]);
  });

  it("sin caracteres de control", () => {
    const msg = "El texto no puede tener caracteres de control";
    expect(mensajes({ direccion: "a\nb" })).toEqual([msg]);
    expect(mensajes({ datosUtiles: [{ pregunta: "a\tb", respuesta: "x" }] })).toEqual([msg]);
    expect(mensajes({ datosUtiles: [{ pregunta: "a", respuesta: "x\u0000y" }] })).toEqual([msg]);
    expect(mensajes({ datosUtiles: [{ pregunta: "a", respuesta: "x\ny" }] })).toEqual([msg]);
  });

  it("hasta 30 datos útiles", () => {
    const n = (k: number) => ({
      datosUtiles: Array.from({ length: k }, (_, i) => ({ pregunta: `p${i}`, respuesta: "r" })),
    });
    expect(parsear(n(30)).success).toBe(true);
    expect(mensajes(n(31))).toEqual(["Se pueden cargar hasta 30 datos útiles"]);
  });

  it("preguntas repetidas", () => {
    expect(
      mensajes({
        datosUtiles: [
          { pregunta: "¿Wifi?", respuesta: "a" },
          { pregunta: "¿Wifi?", respuesta: "b" },
        ],
      }),
    ).toEqual(["La pregunta «¿Wifi?» está repetida"]);
  });
});

describe("diffConfig de info", () => {
  it("sin info vs info vacía → sin cambios", () => {
    expect(diffConfig(configEjemplo(), conInfo(infoVacia()))).toEqual([]);
  });

  it("dirección: agregada, modificada y quitada", () => {
    const a = conInfo(infoVacia());
    const b = conInfo({ ...infoVacia(), direccion: "Av. Siempreviva 742" });
    const c = conInfo({ ...infoVacia(), direccion: "Calle Falsa 123" });
    expect(diffConfig(a, b).map((x) => x.texto)).toEqual([
      "Dirección: se carga «Av. Siempreviva 742»",
    ]);
    expect(diffConfig(b, c).map((x) => x.texto)).toEqual([
      "Dirección: de «Av. Siempreviva 742» a «Calle Falsa 123»",
    ]);
    expect(diffConfig(c, a).map((x) => x.texto)).toEqual(["Dirección: se quita «Calle Falsa 123»"]);
    expect(diffConfig(a, b)[0]).toMatchObject({
      grupo: "info",
      entidad: "info",
      tipo: "agregado",
      clave: "direccion",
      campo: "direccion",
    });
  });

  it("cómo llegar", () => {
    const a = conInfo(infoVacia());
    const b = conInfo({ ...infoVacia(), comoLlegar: "Subte B" });
    expect(diffConfig(a, b).map((x) => x.texto)).toEqual(["Cómo llegar: se carga «Subte B»"]);
  });

  it("medios de pago (orden irrelevante, «otro» con su texto)", () => {
    const a = conInfo({ ...infoVacia(), mediosDePago: ["efectivo", "debito"] });
    const mismo = conInfo({ ...infoVacia(), mediosDePago: ["debito", "efectivo"] });
    const b = conInfo({
      ...infoVacia(),
      mediosDePago: ["efectivo", "mercadopago", "otro"],
      otroMedioDePago: "Cuenta DNI",
    });
    expect(diffConfig(a, mismo)).toEqual([]);
    expect(diffConfig(a, b).map((x) => x.texto)).toEqual([
      "Medios de pago: de efectivo, tarjeta de débito a efectivo, Mercado Pago, Cuenta DNI",
    ]);
    expect(diffConfig(conInfo(infoVacia()), a).map((x) => x.texto)).toEqual([
      "Medios de pago: de ninguno a efectivo, tarjeta de débito",
    ]);
  });

  it("datos útiles: agregado, modificado y eliminado por pregunta", () => {
    const a = conInfo({
      ...infoVacia(),
      datosUtiles: [
        { pregunta: "¿Wifi?", respuesta: "Sí" },
        { pregunta: "¿Estacionamiento?", respuesta: "No" },
      ],
    });
    const b = conInfo({
      ...infoVacia(),
      datosUtiles: [
        { pregunta: "¿Wifi?", respuesta: "Sí, clave en recepción" },
        { pregunta: "¿Mascotas?", respuesta: "Bienvenidas" },
      ],
    });
    expect(diffConfig(a, b).map((x) => x.texto)).toEqual([
      "Se agrega el dato útil «¿Mascotas?»",
      "Dato útil «¿Wifi?»: respuesta de «Sí» a «Sí, clave en recepción»",
      "Se elimina el dato útil «¿Estacionamiento?»",
    ]);
  });
});
