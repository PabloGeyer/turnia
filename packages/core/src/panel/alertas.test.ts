import { describe, expect, it } from "vitest";
import { PreferenciasAlertasSchema } from "./alertas.js";

function mensajes(entrada: unknown): string[] {
  const r = PreferenciasAlertasSchema.safeParse(entrada);
  return r.success ? [] : r.error.issues.map((i) => i.message);
}

describe("PreferenciasAlertasSchema", () => {
  it("defaults: todo activo salvo el resumen semanal (usa IA); horas 08:00 / lun 09:00", () => {
    expect(PreferenciasAlertasSchema.parse({})).toEqual({
      celularVerificado: false,
      senaRecibida: true,
      turnoCancelado: true,
      resumenDiario: { activo: true, hora: "08:00" },
      resumenSemanal: { activo: false, dia: "lun", hora: "09:00" },
      algoAndaMal: true,
    });
  });
  it("cada alerta se puede apagar", () => {
    const r = PreferenciasAlertasSchema.parse({
      senaRecibida: false,
      turnoCancelado: false,
      algoAndaMal: false,
      resumenDiario: { activo: false },
      resumenSemanal: { activo: true, dia: "vie", hora: "18:30" },
    });
    expect(r.senaRecibida).toBe(false);
    expect(r.turnoCancelado).toBe(false);
    expect(r.algoAndaMal).toBe(false);
    expect(r.resumenDiario).toEqual({ activo: false, hora: "08:00" });
    expect(r.resumenSemanal).toEqual({ activo: true, dia: "vie", hora: "18:30" });
  });
  it("normaliza el celular del dueño a E.164", () => {
    expect(PreferenciasAlertasSchema.parse({ celularDueno: "011 15 5555-0000" }).celularDueno).toBe(
      "+5491155550000",
    );
  });
  it("celular inválido: mensaje en español", () => {
    expect(mensajes({ celularDueno: "123" })).toEqual([
      "El celular debe ser un número argentino válido (por ejemplo +54 9 11 5555-0000)",
    ]);
  });
  it("no se puede marcar verificado sin celular", () => {
    expect(mensajes({ celularVerificado: true })).toEqual([
      "Para verificar el celular primero hay que cargarlo",
    ]);
    expect(
      PreferenciasAlertasSchema.parse({ celularDueno: "1155550000", celularVerificado: true })
        .celularVerificado,
    ).toBe(true);
  });
  it("horas y días inválidos", () => {
    expect(mensajes({ resumenDiario: { hora: "8:00" } })).toEqual([
      "La hora debe tener formato HH:MM (por ejemplo 09:30)",
    ]);
    expect(mensajes({ resumenSemanal: { hora: "24:00" } })).toHaveLength(1);
    expect(mensajes({ resumenSemanal: { dia: "lunes" } })).toEqual([
      "El día debe ser lun, mar, mie, jue, vie, sab o dom",
    ]);
  });
  it("rechaza campos desconocidos y tipos erróneos", () => {
    expect(mensajes({ otraCosa: 1 })).toEqual(["Campos desconocidos: «otraCosa»"]);
    expect(mensajes({ resumenDiario: { x: 1 } })).toEqual(["Campos desconocidos: «x»"]);
    expect(mensajes({ senaRecibida: "si" })).toEqual(["Debe ser verdadero o falso"]);
  });
});
