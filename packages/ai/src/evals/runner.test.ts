import { describe, expect, it } from "vitest";
import { crearProveedorFalso, crearSTTFalso } from "../falsos.js";
import { crearProveedoresDesdeEnv } from "../proveedores.js";
import { CASOS } from "./casos.js";
import { proveedorEsperado } from "./falso-esperado.js";
import { correrEvals, MENSAJE_SIN_CLAVE } from "./runner.js";

describe("correrEvals", () => {
  it("sin DEEPSEEK_API_KEY lo dice, sale con 0 y no informa ninguna tasa (S6)", async () => {
    const salida: string[] = [];
    const codigo = await correrEvals({ env: {}, log: (l) => salida.push(l) });
    const texto = salida.join("\n");
    expect(codigo).toBe(0);
    expect(texto).toContain("Sin DEEPSEEK_API_KEY: los evals reales no se corrieron");
    expect(texto).toContain(MENSAJE_SIN_CLAVE);
    expect(texto).not.toMatch(/%|Aprobados|PASA/);
  });

  it("una clave de Groq sola no activa los evals reales", async () => {
    const salida: string[] = [];
    const codigo = await correrEvals({
      env: { GROQ_API_KEY: "gsk-x" },
      log: (l) => salida.push(l),
    });
    expect(codigo).toBe(0);
    expect(salida.join("\n")).toContain(MENSAJE_SIN_CLAVE);
  });

  it("con un proveedor real inyectado corre los casos y reporta la tasa", async () => {
    const salida: string[] = [];
    const sintetico = crearProveedoresDesdeEnv({});
    // Un LLM "real" que contesta lo esperado según la conversación en curso.
    const porCaso = new Map(CASOS.map((c) => [c.turnos[0], c]));
    const llm = {
      nombre: "simulado",
      modo: "real" as const,
      generar: (s: Parameters<ReturnType<typeof crearProveedorFalso>["generar"]>[0]) => {
        const primero = s.mensajes.find((m) => m.rol === "usuario" && !m.texto.startsWith("DATOS"));
        const caso = porCaso.get(primero?.rol === "usuario" ? primero.texto : "");
        if (!caso) throw new Error("caso desconocido");
        return proveedorEsperado(caso).generar(s);
      },
      transmitir: () => {
        throw new Error("no se usa");
      },
    };
    const codigo = await correrEvals({
      args: ["--caso", "bloqueo-cerrar-el-24"],
      proveedores: { ...sintetico, llm, stt: crearSTTFalso(), modo: "mixto" },
      log: (l) => salida.push(l),
    });
    expect(codigo).toBe(0);
    expect(salida.join("\n")).toContain("1/1 (100%)");
  });

  it("un filtro sin coincidencias sale con 1", async () => {
    const errores: string[] = [];
    const llm = { ...crearProveedorFalso(), modo: "real" as const };
    const codigo = await correrEvals({
      args: ["--caso", "no-existe"],
      proveedores: { ...crearProveedoresDesdeEnv({}), llm },
      log: () => {},
      error: (l) => errores.push(l),
    });
    expect(codigo).toBe(1);
    expect(errores.join("")).toContain("no-existe");
  });
});
