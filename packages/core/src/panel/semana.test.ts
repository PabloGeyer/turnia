import { describe, expect, it } from "vitest";
import { metricasSemanales, periodoSemanal, rangoDatosSemanales } from "./semana.js";

const BA = "America/Argentina/Buenos_Aires";
const d = (s: string) => new Date(`${s}-03:00`);

describe("periodoSemanal", () => {
  it("son los 7 días anteriores a hoy (hoy no cuenta) y los 7 de antes", () => {
    // lunes 2030-01-14 09:00 BA
    expect(periodoSemanal(new Date("2030-01-14T12:00:00Z"), BA)).toEqual({
      desde: "2030-01-07",
      hasta: "2030-01-13",
      anteriorDesde: "2029-12-31",
      anteriorHasta: "2030-01-06",
    });
  });
});

describe("metricasSemanales", () => {
  const turno = (id: string, estado: string, inicio: string, extra: object = {}) => ({
    id,
    estado: estado as never,
    inicio: d(inicio),
    fin: new Date(d(inicio).getTime() + 30 * 60_000),
    precio: 7000,
    clienteId: "c1",
    profesionalId: "p1",
    ...extra,
  });
  const base = {
    periodo: periodoSemanal(new Date("2030-01-14T12:00:00Z"), BA),
    zonaHoraria: BA,
    ahora: new Date("2030-01-14T12:00:00Z"),
    franjas: [{ dia: 1 as const, desde: "10:00", hasta: "12:00" }],
    primerTurnoPorCliente: new Map([["c1", d("2030-01-08T10:00:00")]]),
  };
  it("ingresos de la semana (completados a precio completo + seña retenida) vs. la anterior", () => {
    const m = metricasSemanales({
      ...base,
      turnos: [
        turno("t1", "completado", "2030-01-08T10:00:00"),
        turno("t2", "ausente", "2030-01-09T10:00:00"),
        turno("t3", "completado", "2030-01-01T10:00:00"),
        turno("t4", "reservado", "2030-01-10T10:00:00"),
      ],
      pagos: [{ turnoId: "t2", monto: 3000, estado: "aprobado" }],
    });
    expect(m.ingresos).toEqual({
      periodo: 10000,
      anterior: 7000,
      variacionPct: (3000 / 7000) * 100,
    });
    expect(m.turnosPorEstado).toEqual({
      completados: 1,
      cancelados: 0,
      ausentes: 1,
      pendientes: 1,
    });
    expect(m.ausentismo).toEqual({ pct: 50, cantidad: 1, plataPerdida: 7000 });
  });
  it("sin semana anterior no hay variación; sin capacidad no hay ocupación", () => {
    const m = metricasSemanales({
      ...base,
      franjas: [],
      turnos: [turno("t1", "completado", "2030-01-08T10:00:00")],
      pagos: [],
    });
    expect(m.ingresos.variacionPct).toBeNull();
    expect(m.ocupacionPct).toBeNull();
  });
  it("ocupación sobre la agenda abierta de la semana (los lunes de 10 a 12 = 120 min)", () => {
    const m = metricasSemanales({
      ...base,
      turnos: [turno("t1", "completado", "2030-01-07T10:00:00")],
      pagos: [],
    });
    // lunes 07/01 de la semana: 120 min abiertos; un turno de 30 min = 25 %
    expect(m.ocupacionPct).toBe(25);
  });
  it("más pedidos: etiquetas legibles; clientes: nuevo si su primer turno cae en la semana", () => {
    const m = metricasSemanales({
      ...base,
      turnos: [
        turno("t1", "completado", "2030-01-08T10:00:00"),
        turno("t2", "completado", "2030-01-09T10:00:00", { clienteId: "c2" }),
      ],
      primerTurnoPorCliente: new Map([
        ["c1", d("2030-01-08T10:00:00")],
        ["c2", d("2029-11-01T10:00:00")],
      ]),
      pagos: [],
    });
    expect(m.masPedidos.dias[0]).toEqual({ etiqueta: "martes", turnos: 1 });
    expect(m.masPedidos.horarios).toEqual([{ etiqueta: "10:00", turnos: 2 }]);
    expect(m.clientes).toMatchObject({ nuevos: 1, recurrentes: 1 });
  });
});

describe("rangoDatosSemanales", () => {
  it("medianoches locales: 120 días atrás hasta 61 días adelante (cabe en los 400 días de leerDatosMetricas)", () => {
    const r = rangoDatosSemanales(new Date("2030-01-14T12:00:00Z"), BA);
    expect(r.desde.toISOString()).toBe("2029-09-16T03:00:00.000Z");
    expect(r.hasta.toISOString()).toBe("2030-03-16T03:00:00.000Z");
  });
  it("los turnos sin cliente (clienteId vacío) no cuentan como clientes nuevos", () => {
    const m = metricasSemanales({
      periodo: periodoSemanal(new Date("2030-01-14T12:00:00Z"), BA),
      zonaHoraria: BA,
      ahora: new Date("2030-01-14T12:00:00Z"),
      franjas: [],
      primerTurnoPorCliente: new Map(),
      pagos: [],
      turnos: [
        {
          id: "t1",
          estado: "completado",
          inicio: new Date("2030-01-08T13:00:00Z"),
          fin: new Date("2030-01-08T13:30:00Z"),
          precio: 100,
          clienteId: "",
          profesionalId: "p",
        },
      ],
    });
    expect(m.clientes).toEqual({ nuevos: 0, recurrentes: 0, dejaronDeVenir: 0 });
    expect(m.turnosPorEstado.completados).toBe(1);
  });
});
