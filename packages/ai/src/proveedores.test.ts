import { describe, expect, it } from "vitest";
import { crearProveedoresDesdeEnv } from "./proveedores.js";

describe("crearProveedoresDesdeEnv", () => {
  it("sin claves usa los falsos y lo dice explícitamente (S6)", () => {
    const p = crearProveedoresDesdeEnv({});
    expect(p.modo).toBe("falso");
    expect(p.llm.modo).toBe("falso");
    expect(p.stt.modo).toBe("falso");
    expect(p.advertencias).toHaveLength(2);
    expect(p.advertencias.join(" ")).toContain("DEEPSEEK_API_KEY");
    expect(p.advertencias.join(" ")).toContain("GROQ_API_KEY");
  });

  it("claves vacías o en blanco cuentan como ausentes", () => {
    const p = crearProveedoresDesdeEnv({ DEEPSEEK_API_KEY: "  ", GROQ_API_KEY: "" });
    expect(p.modo).toBe("falso");
  });

  it("con ambas claves usa los reales", () => {
    const p = crearProveedoresDesdeEnv({ DEEPSEEK_API_KEY: "sk-a", GROQ_API_KEY: "gsk-b" });
    expect(p.modo).toBe("real");
    expect(p.llm.nombre).toBe("deepseek");
    expect(p.stt.nombre).toBe("groq-whisper");
    expect(p.advertencias).toEqual([]);
  });

  it("con una sola clave es mixto y avisa de la que falta", () => {
    const p = crearProveedoresDesdeEnv({ DEEPSEEK_API_KEY: "sk-a" });
    expect(p.modo).toBe("mixto");
    expect(p.llm.modo).toBe("real");
    expect(p.stt.modo).toBe("falso");
    expect(p.advertencias).toHaveLength(1);
    expect(p.advertencias[0]).not.toContain("sk-a");
  });

  it("el modelo falso por defecto avisa que es modo de prueba", async () => {
    const p = crearProveedoresDesdeEnv({});
    const r = await p.llm.generar({ sistema: "", mensajes: [{ rol: "usuario", texto: "hola" }] });
    expect(r.texto).toContain("modo de prueba");
    expect(r.llamadas).toEqual([]);
  });
});
