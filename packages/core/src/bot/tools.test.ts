import { describe, expect, it } from "vitest";
import {
  CancelarTurnoSchema,
  ConsultarDisponibilidadSchema,
  ConsultarInfoSchema,
  DerivarAPersonaSchema,
  ReprogramarTurnoSchema,
  ReservarTurnoSchema,
  TOOLS_BOT,
} from "./tools.js";

const uuid = "123e4567-e89b-42d3-a456-426614174000";
type Esquema = {
  safeParse: (v: unknown) => { success: boolean; error?: { issues: { message: string }[] } };
};
const msgs = (s: Esquema, v: unknown) => {
  const r = s.safeParse(v);
  return r.success ? [] : (r.error?.issues.map((i) => i.message) ?? []);
};
const MSG_FECHA = "La fecha debe ser AAAA-MM-DD (por ejemplo 2026-12-24)";
const MSG_INICIO = "El inicio debe ser AAAA-MM-DDTHH:MM (por ejemplo 2026-12-24T15:30)";
const MSG_NUEVO = "El nuevo inicio debe ser AAAA-MM-DDTHH:MM (por ejemplo 2026-12-24T15:30)";
const MSG_CONTROL = "El texto no puede tener caracteres de control";
const MSG_ID = "El turno debe identificarse con un id válido";

describe("consultarDisponibilidad", () => {
  it("válida con nombre de servicio, «cualquiera» y rango", () => {
    const r = ConsultarDisponibilidadSchema.parse({
      servicio: "Corte + barba",
      profesional: "cualquiera",
      desde: "2026-12-25",
      hasta: "2026-12-27",
    });
    expect(r.profesional).toBe("cualquiera");
    expect(
      ConsultarDisponibilidadSchema.safeParse({ servicio: "corte", desde: "2026-12-25" }).success,
    ).toBe(true);
  });
  it("fecha inválida", () => {
    expect(msgs(ConsultarDisponibilidadSchema, { servicio: "x", desde: "2026-02-30" })).toEqual([
      MSG_FECHA,
    ]);
    expect(
      msgs(ConsultarDisponibilidadSchema, { servicio: "x", desde: "2026-12-25T10:00" }),
    ).toEqual([MSG_FECHA]);
  });
  it("hasta anterior a desde", () => {
    expect(
      msgs(ConsultarDisponibilidadSchema, {
        servicio: "x",
        desde: "2026-12-25",
        hasta: "2026-12-24",
      }),
    ).toEqual(["«hasta» no puede ser anterior a «desde»"]);
  });
  it("rango máximo de 31 días", () => {
    const base = { servicio: "x", desde: "2026-12-01" };
    expect(ConsultarDisponibilidadSchema.safeParse({ ...base, hasta: "2026-12-31" }).success).toBe(
      true,
    );
    expect(msgs(ConsultarDisponibilidadSchema, { ...base, hasta: "2027-01-02" })).toEqual([
      "El rango no puede superar los 31 días",
    ]);
  });
  it("servicio obligatorio, acotado y sin control; campos extra rechazados", () => {
    const d = "2026-12-25";
    expect(msgs(ConsultarDisponibilidadSchema, { desde: d })).toEqual(["Indicá el servicio"]);
    expect(msgs(ConsultarDisponibilidadSchema, { servicio: "", desde: d })).toEqual([
      "Indicá el servicio",
    ]);
    expect(msgs(ConsultarDisponibilidadSchema, { servicio: "a".repeat(81), desde: d })).toEqual([
      "El servicio no puede superar los 80 caracteres",
    ]);
    expect(msgs(ConsultarDisponibilidadSchema, { servicio: "a\nb", desde: d })).toEqual([
      MSG_CONTROL,
    ]);
    expect(
      msgs(ConsultarDisponibilidadSchema, { servicio: "x", desde: d, negocioId: uuid }),
    ).toEqual(["Campos desconocidos: «negocioId»"]);
  });
});

describe("reservarTurno", () => {
  const ok = { servicio: "corte", profesional: "cualquiera", inicio: "2026-12-25T15:30" };
  it("válida, con nombre opcional", () => {
    expect(ReservarTurnoSchema.safeParse(ok).success).toBe(true);
    expect(ReservarTurnoSchema.parse({ ...ok, nombreCliente: "  Ana  " }).nombreCliente).toBe(
      "Ana",
    );
  });
  it("profesional obligatorio (o «cualquiera»)", () => {
    expect(msgs(ReservarTurnoSchema, { servicio: "corte", inicio: ok.inicio })).toEqual([
      "Indicá el profesional o «cualquiera»",
    ]);
  });
  it("inicio debe ser fecha y hora local", () => {
    for (const inicio of ["2026-12-25", "2026-12-25T25:00", "2026-12-25T15:30:00Z", "mañana"]) {
      expect(msgs(ReservarTurnoSchema, { ...ok, inicio })).toEqual([MSG_INICIO]);
    }
    expect(msgs(ReservarTurnoSchema, { ...ok, inicio: "2026-02-30T10:00" })).toEqual([MSG_INICIO]);
  });
  it("nombreCliente: ≤ 80, sin control", () => {
    expect(msgs(ReservarTurnoSchema, { ...ok, nombreCliente: "a".repeat(81) })).toEqual([
      "El nombre no puede superar los 80 caracteres",
    ]);
    expect(msgs(ReservarTurnoSchema, { ...ok, nombreCliente: "a\u0000" })).toEqual([MSG_CONTROL]);
  });
});

describe("reprogramarTurno / cancelarTurno", () => {
  it("turnoId opcional (uuid); nuevoInicio local", () => {
    expect(ReprogramarTurnoSchema.safeParse({ nuevoInicio: "2026-12-26T10:00" }).success).toBe(
      true,
    );
    expect(
      ReprogramarTurnoSchema.safeParse({ turnoId: uuid, nuevoInicio: "2026-12-26T10:00" }).success,
    ).toBe(true);
    expect(
      msgs(ReprogramarTurnoSchema, { turnoId: "123", nuevoInicio: "2026-12-26T10:00" }),
    ).toEqual([MSG_ID]);
    expect(msgs(ReprogramarTurnoSchema, { turnoId: uuid })).toEqual([MSG_NUEVO]);
  });
  it("cancelar: turnoId opcional", () => {
    expect(CancelarTurnoSchema.safeParse({}).success).toBe(true);
    expect(CancelarTurnoSchema.safeParse({ turnoId: uuid }).success).toBe(true);
    expect(msgs(CancelarTurnoSchema, { turnoId: "x" })).toEqual([MSG_ID]);
    expect(msgs(CancelarTurnoSchema, { otro: 1 })).toEqual(["Campos desconocidos: «otro»"]);
  });
});

describe("consultarInfo / derivarAPersona", () => {
  it("consultarInfo: tema opcional de la lista cerrada", () => {
    expect(ConsultarInfoSchema.safeParse({}).success).toBe(true);
    for (const tema of ["direccion", "medios_de_pago", "datos_utiles", "horarios", "servicios"]) {
      expect(ConsultarInfoSchema.safeParse({ tema }).success).toBe(true);
    }
    expect(msgs(ConsultarInfoSchema, { tema: "secretos" })).toEqual([
      "El tema debe ser: direccion, medios_de_pago, datos_utiles, horarios o servicios",
    ]);
  });
  it("derivarAPersona: motivo obligatorio, ≤ 300, sin control", () => {
    expect(DerivarAPersonaSchema.safeParse({ motivo: "Quiere hablar de un reclamo" }).success).toBe(
      true,
    );
    expect(msgs(DerivarAPersonaSchema, {})).toEqual(["Indicá el motivo de la derivación"]);
    expect(msgs(DerivarAPersonaSchema, { motivo: "  " })).toEqual([
      "Indicá el motivo de la derivación",
    ]);
    expect(DerivarAPersonaSchema.safeParse({ motivo: "a".repeat(300) }).success).toBe(true);
    expect(msgs(DerivarAPersonaSchema, { motivo: "a".repeat(301) })).toEqual([
      "El motivo no puede superar los 300 caracteres",
    ]);
    expect(msgs(DerivarAPersonaSchema, { motivo: "a\nb" })).toEqual([MSG_CONTROL]);
  });
  it("TOOLS_BOT expone las seis tools por nombre", () => {
    expect(Object.keys(TOOLS_BOT).sort()).toEqual([
      "cancelarTurno",
      "consultarDisponibilidad",
      "consultarInfo",
      "derivarAPersona",
      "reprogramarTurno",
      "reservarTurno",
    ]);
  });
});
