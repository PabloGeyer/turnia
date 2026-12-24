import type { DatosMetricas, TurnoParaMetricas } from "@turnia/db";
import { describe, expect, it } from "vitest";
import { armarMetricas, etiquetaMes, mesActual, mesesDisponibles, resolverMes } from "./metricas";

const ZONA = "America/Argentina/Buenos_Aires";
const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const P = "33333333-3333-4333-8333-333333333333";
const S = "44444444-4444-4444-8444-444444444444";

let n = 0;
function turno(inicio: string, o: Partial<TurnoParaMetricas> = {}): TurnoParaMetricas {
  const i = new Date(inicio);
  return {
    id: `00000000-0000-4000-8000-${String(n++).padStart(12, "0")}`,
    estado: "completado",
    inicio: i,
    fin: new Date(i.getTime() + 30 * 60_000),
    precio: 7000,
    senaMonto: 0,
    clienteId: C1,
    profesionalId: P,
    servicioId: S,
    ...o,
  };
}

function datos(turnos: TurnoParaMetricas[], extra: Partial<DatosMetricas> = {}): DatosMetricas {
  return {
    turnos,
    pagos: [],
    franjas: [0, 1, 2, 3, 4, 5, 6].map((d) => ({
      profesionalId: null,
      diaSemana: d,
      desde: "09:00:00",
      hasta: "10:00:00",
    })),
    bloqueos: [],
    feriados: [],
    profesionales: [{ id: P, activo: true, diasFranco: [], horariosPropios: false }],
    config: { zonaHoraria: ZONA, atiendeFeriados: false },
    clientesPrimerTurno: [],
    ...extra,
  };
}

const AHORA = new Date("2026-03-20T15:00:00Z");

describe("mes: selección y etiquetas", () => {
  it("el mes actual es el de la hora local del negocio (no el de UTC)", () => {
    expect(mesActual(new Date("2026-04-01T02:30:00Z"), ZONA)).toBe("2026-03");
    expect(mesActual(new Date("2026-04-01T03:00:00Z"), ZONA)).toBe("2026-04");
  });

  it("resolverMes acepta AAAA-MM pasado o actual; lo inválido o futuro cae al actual", () => {
    expect(resolverMes("2026-01", AHORA, ZONA)).toBe("2026-01");
    expect(resolverMes("2026-03", AHORA, ZONA)).toBe("2026-03");
    for (const malo of [
      undefined,
      "",
      "2026-13",
      "2026-4",
      "abril",
      "2026-04",
      "2099-01",
      "2026-03-01",
      "1999-12",
      "2026-03; drop",
      ["2026-01"],
    ]) {
      expect(resolverMes(malo, AHORA, ZONA)).toBe("2026-03");
    }
  });

  it("mesesDisponibles lista el actual y los 11 anteriores, del más nuevo al más viejo, cruzando el año", () => {
    const m = mesesDisponibles(AHORA, ZONA);
    expect(m).toHaveLength(12);
    expect(m[0]).toBe("2026-03");
    expect(m[2]).toBe("2026-01");
    expect(m[3]).toBe("2025-12");
    expect(m[11]).toBe("2025-04");
  });

  it("etiquetaMes escribe el mes en español", () => {
    expect(etiquetaMes("2026-03")).toBe("marzo de 2026");
    expect(etiquetaMes("2025-12")).toBe("diciembre de 2025");
  });
});

describe("armarMetricas (S2): límites del mes en hora local", () => {
  const delMes = [
    turno("2026-03-01T03:00:00Z"), // 00:00 local del 1 de marzo: entra
    turno("2026-04-01T02:59:00Z"), // 23:59 local del 31 de marzo: entra
  ];
  const fuera = [
    turno("2026-03-01T02:59:00Z", { precio: 100_000 }), // 23:59 local del 28 de febrero: febrero
    turno("2026-04-01T03:00:00Z", { precio: 100_000 }), // 00:00 local del 1 de abril: abril
  ];

  it("un turno pertenece al mes de su fecha local, no al de UTC", () => {
    const m = armarMetricas({
      mes: "2026-03",
      ahora: AHORA,
      datos: datos([...delMes, ...fuera]),
      datosInactividad: datos([]),
    });
    expect(m.ingresos.actual).toBe(14_000);
    expect(m.ingresos.anterior).toBe(100_000);
    expect(m.turnos.total).toBe(2);
    expect(m.turnos.porEstado.completado).toBe(2);
  });

  it("sin turnos en el mes anterior: anterior 0 y porcentaje null (sin base de comparación)", () => {
    const m = armarMetricas({
      mes: "2026-03",
      ahora: AHORA,
      datos: datos(delMes),
      datosInactividad: datos([]),
    });
    expect(m.ingresos.anterior).toBe(0);
    expect(m.ingresos.variacion).toEqual({ absoluta: 14_000, porcentaje: null });
  });

  it("variación porcentual cuando el mes anterior tuvo ingresos", () => {
    const m = armarMetricas({
      mes: "2026-03",
      ahora: AHORA,
      datos: datos([...delMes, turno("2026-02-10T15:00:00Z", { precio: 7000 })]),
      datosInactividad: datos([]),
    });
    expect(m.ingresos).toMatchObject({ actual: 14_000, anterior: 7000 });
    expect(m.ingresos.variacion.porcentaje).toBe(100);
  });

  it("ocupación sobre la capacidad real del mes (horario del negocio)", () => {
    const m = armarMetricas({
      mes: "2026-03",
      ahora: AHORA,
      datos: datos([turno("2026-03-10T12:00:00Z", { estado: "reservado" })]),
      datosInactividad: datos([]),
    });
    expect(m.turnos.minutosOcupados).toBe(30);
    expect(m.turnos.minutosDisponibles).toBe(31 * 60);
    expect(m.turnos.ocupacion).toBeCloseTo(30 / (31 * 60));
  });

  it("ausentismo y plata perdida del mes elegido", () => {
    const m = armarMetricas({
      mes: "2026-03",
      ahora: AHORA,
      datos: datos([
        turno("2026-03-05T15:00:00Z", { estado: "ausente", precio: 5000 }),
        turno("2026-03-06T15:00:00Z"),
        turno("2026-02-06T15:00:00Z", { estado: "ausente", precio: 9000 }),
      ]),
      datosInactividad: datos([]),
    });
    expect(m.ausentismo).toMatchObject({
      ausentes: 1,
      atendidos: 1,
      tasa: 0.5,
      plataPerdida: 5000,
    });
  });

  it("clientes nuevos vs recurrentes usa el primer turno de toda la historia; los turnos sin cliente no cuentan", () => {
    const m = armarMetricas({
      mes: "2026-03",
      ahora: AHORA,
      datos: datos(
        [
          turno("2026-03-05T15:00:00Z", { clienteId: C1 }),
          turno("2026-03-06T15:00:00Z", { clienteId: C2 }),
          turno("2026-03-07T15:00:00Z", { clienteId: null }),
        ],
        {
          clientesPrimerTurno: [
            { clienteId: C1, primerInicio: new Date("2025-06-01T15:00:00Z") },
            { clienteId: C2, primerInicio: new Date("2026-03-06T15:00:00Z") },
          ],
        },
      ),
      datosInactividad: datos([]),
    });
    expect(m.clientes).toEqual({ nuevos: 1, recurrentes: 1 });
  });

  it("días y horarios más pedidos en hora local", () => {
    const m = armarMetricas({
      mes: "2026-03",
      ahora: AHORA,
      // 2026-03-09 es lunes; 21:30Z = 18:30 local
      datos: datos([
        turno("2026-03-09T21:30:00Z", { estado: "reservado" }),
        turno("2026-03-16T21:45:00Z", { estado: "completado" }),
        turno("2026-03-11T13:00:00Z", { estado: "completado" }),
      ]),
      datosInactividad: datos([]),
    });
    expect(m.masPedidos.dias[0]).toEqual({ dia: "lun", cantidad: 2 });
    expect(m.masPedidos.horarios[0]).toEqual({ hora: "18:00", cantidad: 2 });
  });
});

describe("armarMetricas: clientes que dejaron de venir", () => {
  it("2+ turnos y ninguno en 60 días (futuros incluidos), contando el primer turno de la historia", () => {
    const m = armarMetricas({
      mes: "2026-03",
      ahora: AHORA,
      datos: datos([]),
      datosInactividad: datos(
        [
          turno("2025-12-01T15:00:00Z", { clienteId: C1 }),
          turno("2026-03-30T15:00:00Z", { clienteId: C2, estado: "reservado" }), // tiene uno futuro
          turno("2025-12-02T15:00:00Z", { clienteId: C2 }),
        ],
        {
          clientesPrimerTurno: [
            { clienteId: C1, primerInicio: new Date("2024-01-01T15:00:00Z") },
            { clienteId: C2, primerInicio: new Date("2025-12-02T15:00:00Z") },
          ],
        },
      ),
    });
    expect(m.dejaronDeVenir.map((c) => c.clienteId)).toEqual([C1]);
    expect(m.dejaronDeVenir[0]?.diasSinVenir).toBeGreaterThanOrEqual(60);
  });
});
