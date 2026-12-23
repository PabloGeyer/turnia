import { describe, expect, it } from "vitest";
import {
  ausentismo,
  clientesNuevosVsRecurrentes,
  clientesQueDejaronDeVenir,
  ingresosDelMes,
  limitesDelMes,
  masPedidos,
  type PagoPanel,
  PanelError,
  type TurnoPanel,
  turnosYOcupacion,
} from "./metricas.js";

const BA = "America/Argentina/Buenos_Aires"; // UTC-3 todo el año
const MAD = "Europe/Madrid";
const H = 3_600_000;
const DIA = 24 * H;

function turno(p: Omit<Partial<TurnoPanel>, "inicio"> & { inicio: string }): TurnoPanel {
  const inicio = new Date(p.inicio);
  return {
    id: p.id ?? `t-${p.inicio}`,
    estado: "completado",
    fin: new Date(inicio.getTime() + H),
    precio: 1000,
    clienteId: "c1",
    profesionalId: "p1",
    ...p,
    inicio,
  };
}

describe("limitesDelMes", () => {
  it("usa la medianoche local del negocio (no UTC)", () => {
    const l = limitesDelMes("2026-03", BA);
    expect(l.desde.toISOString()).toBe("2026-03-01T03:00:00.000Z");
    expect(l.hasta.toISOString()).toBe("2026-04-01T03:00:00.000Z");
  });
  it("es seguro con DST (Madrid, marzo tiene 743 h)", () => {
    const l = limitesDelMes("2026-03", MAD);
    expect(l.desde.toISOString()).toBe("2026-02-28T23:00:00.000Z");
    expect(l.hasta.toISOString()).toBe("2026-03-31T22:00:00.000Z");
    expect((l.hasta.getTime() - l.desde.getTime()) / H).toBe(743);
  });
  it("rechaza meses inválidos", () => {
    expect(() => limitesDelMes("2026-13", BA)).toThrow(PanelError);
    expect(() => limitesDelMes("2026-1", BA)).toThrow("AAAA-MM");
  });
});

describe("ingresosDelMes", () => {
  const turnos: TurnoPanel[] = [
    turno({ id: "a", inicio: "2026-03-10T15:00:00Z", precio: 5000 }),
    // 2026-04-01T02:59:59Z sigue siendo 31 de marzo en Buenos Aires
    turno({ id: "b", inicio: "2026-04-01T02:59:59Z", precio: 2000 }),
    // 03:00:00Z ya es 1 de abril local
    turno({ id: "c", inicio: "2026-04-01T03:00:00Z", precio: 9000 }),
    turno({ id: "d", inicio: "2026-02-20T15:00:00Z", precio: 3000 }),
    turno({ id: "e", inicio: "2026-03-12T15:00:00Z", estado: "ausente", precio: 4000 }),
    turno({ id: "f", inicio: "2026-03-13T15:00:00Z", estado: "cancelado", precio: 4000 }),
    turno({ id: "g", inicio: "2026-03-14T15:00:00Z", estado: "reservado", precio: 4000 }),
    turno({ id: "h", inicio: "2026-03-15T15:00:00Z", estado: "pendiente_sena", precio: 4000 }),
  ];
  const pagos: PagoPanel[] = [
    { turnoId: "e", monto: 1000, estado: "aprobado" }, // ausente: seña retenida
    { turnoId: "f", monto: 800, estado: "aprobado" }, // cancelado sin reembolso: retenida
    { turnoId: "g", monto: 700, estado: "aprobado" }, // reservado: todavía no
    { turnoId: "a", monto: 500, estado: "aprobado" }, // completado: ya está en el precio
  ];

  it("suma completados + señas retenidas de ausentes/cancelados; ignora reservados y pendientes", () => {
    const r = ingresosDelMes({ turnos, pagos, mes: "2026-03", zonaHoraria: BA });
    expect(r.actual).toBe(5000 + 2000 + 1000 + 800);
    expect(r.anterior).toBe(3000);
    expect(r.variacion.absoluta).toBe(r.actual - 3000);
    expect(r.variacion.porcentaje).toBeCloseTo(((8800 - 3000) / 3000) * 100);
  });
  it("seña reembolsada no cuenta", () => {
    const r = ingresosDelMes({
      turnos,
      pagos: [{ turnoId: "f", monto: 800, estado: "reembolsado" }],
      mes: "2026-03",
      zonaHoraria: BA,
    });
    expect(r.actual).toBe(7000);
    expect(r.senasRetenidas).toBe(0);
  });
  it("mes anterior en cero: porcentaje null", () => {
    const r = ingresosDelMes({ turnos, pagos, mes: "2026-02", zonaHoraria: BA });
    expect(r.actual).toBe(3000);
    const sin = ingresosDelMes({ turnos, pagos, mes: "2026-01", zonaHoraria: BA });
    expect(sin.actual).toBe(0);
    expect(sin.variacion).toEqual({ absoluta: 0, porcentaje: null });
    const nuevo = ingresosDelMes({ turnos, pagos, mes: "2026-03", zonaHoraria: BA });
    expect(nuevo.variacion.porcentaje).not.toBeNull();
    const desdeCero = ingresosDelMes({
      turnos: [turno({ inicio: "2026-03-10T15:00:00Z", precio: 100 })],
      pagos: [],
      mes: "2026-03",
      zonaHoraria: BA,
    });
    expect(desdeCero.anterior).toBe(0);
    expect(desdeCero.variacion).toEqual({ absoluta: 100, porcentaje: null });
  });
  it("enero compara con diciembre del año anterior", () => {
    const r = ingresosDelMes({
      turnos: [
        turno({ inicio: "2025-12-31T14:00:00Z", precio: 100 }),
        turno({ inicio: "2026-01-05T14:00:00Z", precio: 150 }),
      ],
      pagos: [],
      mes: "2026-01",
      zonaHoraria: BA,
    });
    expect(r).toMatchObject({ actual: 150, anterior: 100 });
    expect(r.variacion.porcentaje).toBe(50);
  });
  it("caída: variación negativa", () => {
    const r = ingresosDelMes({
      turnos: [
        turno({ inicio: "2026-02-05T14:00:00Z", precio: 200 }),
        turno({ inicio: "2026-03-05T14:00:00Z", precio: 100 }),
      ],
      pagos: [],
      mes: "2026-03",
      zonaHoraria: BA,
    });
    expect(r.variacion).toEqual({ absoluta: -100, porcentaje: -50 });
  });
});

describe("turnosYOcupacion", () => {
  const base = {
    mes: "2026-03",
    zonaHoraria: BA,
    franjas: [1, 2, 3, 4, 5].map((dia) => ({ dia: dia as 1, desde: "09:00", hasta: "17:00" })),
  };
  // marzo 2026: 22 días hábiles (lun-vie) × 8 h = 176 h con un profesional
  it("cuenta por estado y calcula ocupación = minutos reservados / minutos disponibles", () => {
    const turnos = [
      turno({
        inicio: "2026-03-02T12:00:00Z",
        estado: "completado",
        fin: new Date("2026-03-02T14:00:00Z"),
      }),
      turno({ inicio: "2026-03-03T12:00:00Z", estado: "ausente" }),
      turno({ inicio: "2026-03-04T12:00:00Z", estado: "reservado" }),
      turno({ inicio: "2026-03-05T12:00:00Z", estado: "cancelado" }),
      turno({ inicio: "2026-03-06T12:00:00Z", estado: "pendiente_sena" }),
      turno({ inicio: "2026-04-06T12:00:00Z", estado: "completado" }),
    ];
    const r = turnosYOcupacion({ ...base, turnos });
    expect(r.porEstado).toEqual({
      pendiente_sena: 1,
      reservado: 1,
      cancelado: 1,
      completado: 1,
      ausente: 1,
    });
    expect(r.total).toBe(5);
    expect(r.minutosDisponibles).toBe(22 * 8 * 60);
    expect(r.minutosOcupados).toBe((2 + 1 + 1) * 60);
    expect(r.ocupacion).toBeCloseTo(240 / (22 * 480));
  });
  it("feriados, francos y bloqueos restan capacidad; cada profesional suma la suya", () => {
    const r = turnosYOcupacion({
      ...base,
      turnos: [],
      feriados: ["2026-03-23", "2026-03-24"],
      bloqueos: [{ desde: "2026-03-02", hasta: "2026-03-02" }],
      profesionales: [
        { id: "p1", servicioIds: [], francos: ["2026-03-03"] },
        { id: "p2", servicioIds: [], franjas: [{ dia: 6, desde: "10:00", hasta: "12:00" }] },
      ],
    });
    // p1: 22 hábiles − 2 feriados − 1 bloqueo − 1 franco = 18 días × 480
    // p2: sábados de marzo 2026: 7,14,21,28 = 4 × 120 (bloqueo y feriados no tocan sábados)
    expect(r.minutosDisponibles).toBe(18 * 480 + 4 * 120);
  });
  it("bloqueo parcial por profesional e intervalo; atiendeFeriados ignora feriados", () => {
    const r = turnosYOcupacion({
      ...base,
      turnos: [],
      mes: "2026-03",
      feriados: ["2026-03-02"],
      atiendeFeriados: true,
      bloqueos: [
        {
          profesionalId: "p1",
          inicio: new Date("2026-03-02T12:00:00Z"),
          fin: new Date("2026-03-02T14:00:00Z"),
        },
        { profesionalId: "otro", desde: "2026-03-09", hasta: "2026-03-13" },
      ],
      profesionales: [{ id: "p1", servicioIds: [], diasFranco: [5] }],
    });
    // 22 hábiles − 4 viernes (6,13,20,27) = 18 días × 480 − 120 de bloqueo
    expect(r.minutosDisponibles).toBe(18 * 480 - 120);
  });
  it("sin capacidad: ocupación null; DST: día de 23 h cuenta horas reales", () => {
    const vacio = turnosYOcupacion({ ...base, franjas: [], turnos: [] });
    expect(vacio.ocupacion).toBeNull();
    const dst = turnosYOcupacion({
      mes: "2026-03",
      zonaHoraria: MAD,
      turnos: [],
      // domingo 29 de marzo de 2026: de 00:00 a 06:00 hay 5 h reales
      franjas: [{ dia: 0, desde: "00:00", hasta: "06:00" }],
    });
    // domingos de marzo 2026: 1, 8, 15, 22 (6 h) y 29 (5 h reales por el cambio de hora)
    expect(dst.minutosDisponibles).toBe((6 * 4 + 5) * 60);
  });
  it("la ocupación no pasa de 1", () => {
    const r = turnosYOcupacion({
      mes: "2026-03",
      zonaHoraria: BA,
      franjas: [{ dia: 1, desde: "09:00", hasta: "10:00" }],
      turnos: [turno({ inicio: "2026-03-02T12:00:00Z", fin: new Date("2026-03-02T20:00:00Z") })],
    });
    expect(r.ocupacion).toBe(1);
  });
});

describe("ausentismo", () => {
  const mes = { mes: "2026-03", zonaHoraria: BA };
  it("ausentes / (completados + ausentes) y plata perdida", () => {
    const r = ausentismo({
      ...mes,
      turnos: [
        turno({ inicio: "2026-03-02T12:00:00Z", estado: "completado" }),
        turno({ inicio: "2026-03-03T12:00:00Z", estado: "completado" }),
        turno({ inicio: "2026-03-04T12:00:00Z", estado: "completado" }),
        turno({ inicio: "2026-03-05T12:00:00Z", estado: "ausente", precio: 7000 }),
        turno({ inicio: "2026-03-06T12:00:00Z", estado: "cancelado" }),
        turno({ inicio: "2026-03-07T12:00:00Z", estado: "reservado" }),
        turno({ inicio: "2026-04-07T12:00:00Z", estado: "ausente", precio: 9999 }),
      ],
    });
    expect(r).toEqual({ ausentes: 1, atendidos: 3, tasa: 0.25, plataPerdida: 7000 });
  });
  it("sin turnos cerrados: tasa null", () => {
    expect(ausentismo({ ...mes, turnos: [] })).toEqual({
      ausentes: 0,
      atendidos: 0,
      tasa: null,
      plataPerdida: 0,
    });
  });
  it("todos ausentes = 100 %", () => {
    const r = ausentismo({
      ...mes,
      turnos: [turno({ inicio: "2026-03-02T12:00:00Z", estado: "ausente", precio: 1 })],
    });
    expect(r.tasa).toBe(1);
  });
});

describe("masPedidos", () => {
  it("top de días y horarios en hora local; excluye cancelados y pendientes", () => {
    const turnos = [
      // lunes 2 de marzo 2026, 21:00Z = 18:00 local
      turno({ inicio: "2026-03-02T21:00:00Z" }),
      turno({ inicio: "2026-03-09T21:30:00Z" }), // lunes 18:30 → misma hora 18
      turno({ inicio: "2026-03-10T12:00:00Z" }), // martes 09:00
      // 02:00Z del miércoles = martes 23:00 local
      turno({ inicio: "2026-03-11T02:00:00Z" }),
      turno({ inicio: "2026-03-12T12:00:00Z", estado: "cancelado" }),
      turno({ inicio: "2026-03-12T12:00:00Z", estado: "pendiente_sena" }),
      turno({ inicio: "2026-04-13T12:00:00Z" }),
    ];
    const r = masPedidos({ turnos, mes: "2026-03", zonaHoraria: BA, top: 2 });
    expect(r.dias).toEqual([
      { dia: "lun", cantidad: 2 },
      { dia: "mar", cantidad: 2 },
    ]);
    expect(r.horarios).toEqual([
      { hora: "18:00", cantidad: 2 },
      { hora: "09:00", cantidad: 1 },
    ]);
  });
  it("por defecto devuelve hasta 3 y desempata por orden; DST usa la hora local", () => {
    const r = masPedidos({
      turnos: [
        turno({ inicio: "2026-03-29T10:00:00Z" }), // Madrid verano: 12:00
        turno({ inicio: "2026-03-28T10:00:00Z" }), // Madrid invierno: 11:00
      ],
      mes: "2026-03",
      zonaHoraria: MAD,
    });
    expect(r.horarios).toEqual([
      { hora: "11:00", cantidad: 1 },
      { hora: "12:00", cantidad: 1 },
    ]);
    expect(r.dias).toEqual([
      { dia: "sab", cantidad: 1 },
      { dia: "dom", cantidad: 1 },
    ]);
  });
  it("sin turnos: listas vacías", () => {
    expect(masPedidos({ turnos: [], mes: "2026-03", zonaHoraria: BA })).toEqual({
      dias: [],
      horarios: [],
    });
  });
});

describe("clientes nuevos vs recurrentes", () => {
  const mes = { mes: "2026-03", zonaHoraria: BA };
  it("nuevo = primer turno del cliente cae en el período; recurrente = tuvo antes", () => {
    const r = clientesNuevosVsRecurrentes({
      ...mes,
      turnos: [
        turno({ inicio: "2026-03-05T12:00:00Z", clienteId: "nuevo" }),
        turno({ inicio: "2026-03-06T12:00:00Z", clienteId: "nuevo" }),
        turno({ inicio: "2026-03-07T12:00:00Z", clienteId: "viejo" }),
        turno({ inicio: "2026-02-07T12:00:00Z", clienteId: "viejo" }),
        // 02:59Z del 1/3 = 28/2 local: cuenta como anterior
        turno({ inicio: "2026-03-01T02:59:00Z", clienteId: "borde" }),
        turno({ inicio: "2026-03-01T03:00:00Z", clienteId: "borde" }),
        turno({ inicio: "2026-03-08T12:00:00Z", clienteId: "cancelo", estado: "cancelado" }),
        turno({ inicio: "2026-04-08T12:00:00Z", clienteId: "futuro" }),
      ],
    });
    expect(r).toEqual({ nuevos: 1, recurrentes: 2 });
  });
  it("un cliente cuyo único turno anterior se canceló sigue siendo nuevo", () => {
    const r = clientesNuevosVsRecurrentes({
      ...mes,
      turnos: [
        turno({ inicio: "2026-02-05T12:00:00Z", clienteId: "x", estado: "cancelado" }),
        turno({ inicio: "2026-03-05T12:00:00Z", clienteId: "x" }),
      ],
    });
    expect(r).toEqual({ nuevos: 1, recurrentes: 0 });
  });
});

describe("clientesQueDejaronDeVenir", () => {
  const ahora = new Date("2026-06-01T12:00:00Z");
  const ago = (dias: number) => new Date(ahora.getTime() - dias * DIA).toISOString();
  it("≥ 2 turnos y sin turnos en los últimos 60 días (exactamente 60 = dejó de venir)", () => {
    const r = clientesQueDejaronDeVenir({
      ahora,
      turnos: [
        turno({ inicio: ago(100), clienteId: "a" }),
        turno({ inicio: ago(60), clienteId: "a" }),
        turno({ inicio: ago(200), clienteId: "b" }),
        turno({ inicio: ago(59), clienteId: "b" }), // vino hace 59 días: sigue activo
        turno({ inicio: ago(300), clienteId: "solo1" }), // un único turno: no
        turno({ inicio: ago(300), clienteId: "c" }),
        turno({ inicio: ago(120), clienteId: "c" }),
        turno({ inicio: ago(-5), clienteId: "c", estado: "reservado" }), // turno futuro: activo
        turno({ inicio: ago(400), clienteId: "d", estado: "cancelado" }),
        turno({ inicio: ago(300), clienteId: "d", estado: "cancelado" }),
      ],
    });
    expect(r).toEqual([
      { clienteId: "a", turnos: 2, ultimoTurno: new Date(ago(60)), diasSinVenir: 60 },
    ]);
  });
  it("umbral configurable y orden: el que hace más que no viene primero", () => {
    const r = clientesQueDejaronDeVenir({
      ahora,
      dias: 30,
      turnos: [
        turno({ inicio: ago(90), clienteId: "a" }),
        turno({ inicio: ago(80), clienteId: "a" }),
        turno({ inicio: ago(50), clienteId: "b" }),
        turno({ inicio: ago(40), clienteId: "b" }),
        turno({ inicio: ago(31), clienteId: "e" }),
        turno({ inicio: ago(35), clienteId: "e" }),
      ],
    });
    expect(r.map((c) => c.clienteId)).toEqual(["a", "b", "e"]);
    expect(r[0]?.diasSinVenir).toBe(80);
  });
  it("rechaza umbral inválido", () => {
    expect(() => clientesQueDejaronDeVenir({ ahora, dias: 0, turnos: [] })).toThrow(PanelError);
  });
});
