import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AgendaPrueba,
  sembrarAgenda,
  sembrarCliente,
  sembrarTurno,
} from "../../test-support/agenda";
import { type BasePrueba, crearBasePrueba } from "../../test-support/base-datos";
import { cargarMetricas } from "./metricas";

let base: BasePrueba;
let agenda: AgendaPrueba;
let agenda2: AgendaPrueba;
const AHORA = new Date("2026-03-20T15:00:00Z");
const dia = (iso: string) => new Date(iso);
let ana: string;
let beto: string;
let borrada: string;
let ajena: string;

beforeAll(async () => {
  base = await crearBasePrueba();
  agenda = await sembrarAgenda(base, base.negocio);
  agenda2 = await sembrarAgenda(base, base.negocio2);
  await base.admin.query(
    "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) select $1, d, '09:00', '18:00' from generate_series(0, 6) d",
    [base.negocio],
  );
  ana = await sembrarCliente(base, base.negocio, "<b>Ana</b> & Co");
  beto = await sembrarCliente(base, base.negocio, "Beto");
  borrada = await sembrarCliente(base, base.negocio, "Borrada");
  ajena = await sembrarCliente(base, base.negocio2, "Ajena");
  // Marzo 2026 (hora de Buenos Aires)
  await sembrarTurno(base, agenda, {
    inicio: dia("2026-03-01T03:00:00Z"),
    estado: "completado",
    clienteId: ana,
  });
  await sembrarTurno(base, agenda, {
    inicio: dia("2026-03-02T13:00:00Z"),
    estado: "ausente",
    clienteId: beto,
    precio: 5000,
  });
  await sembrarTurno(base, agenda, {
    inicio: dia("2026-03-25T13:00:00Z"),
    estado: "reservado",
    clienteId: beto,
  });
  // Borde: 23:30 local del 28 de febrero → febrero
  await sembrarTurno(base, agenda, {
    inicio: dia("2026-03-01T02:30:00Z"),
    estado: "completado",
    clienteId: ana,
    precio: 3000,
  });
  // Clientes que dejaron de venir (último turno hace > 60 días, 2 turnos)
  await sembrarTurno(base, agenda, {
    inicio: dia("2025-10-01T13:00:00Z"),
    estado: "completado",
    clienteId: borrada,
  });
  await sembrarTurno(base, agenda, {
    inicio: dia("2025-11-01T13:00:00Z"),
    estado: "completado",
    clienteId: borrada,
  });
  await base.admin.query(
    "update cliente set borrado_at = now(), nombre = null, telefono = null where id = $1",
    [borrada],
  );
  // Otro negocio: nunca debe sumar acá
  await sembrarTurno(base, agenda2, {
    inicio: dia("2026-03-05T13:00:00Z"),
    estado: "completado",
    clienteId: ajena,
    precio: 999_999,
  });
}, 60_000);
afterAll(async () => {
  await base?.cerrar();
});

const ctx = (usuarioId: string, negocioId: string) => ({ usuarioId, negocioId });

describe("cargarMetricas (S2, S10)", () => {
  it("calcula el mes elegido contra el anterior en hora local, solo con datos del negocio activo", async () => {
    const m = await cargarMetricas(base.db, ctx(base.owner, base.negocio), {
      mes: "2026-03",
      ahora: AHORA,
    });
    expect(m).toMatchObject({ mes: "2026-03", mesAnterior: "2026-02" });
    // marzo: completado 7000 + ausente (sin seña aprobada) 0; febrero: 23:59 local del 28 = 3000
    expect(m.ingresos).toMatchObject({ actual: 7000, anterior: 3000 });
    expect(m.turnos.total).toBe(3);
    expect(m.turnos.porEstado).toMatchObject({ completado: 1, ausente: 1, reservado: 1 });
    expect(m.turnos.minutosDisponibles).toBeGreaterThan(0);
    expect(m.ausentismo).toMatchObject({ ausentes: 1, atendidos: 1, plataPerdida: 5000 });
    expect(m.zonaHoraria).toBe("America/Argentina/Buenos_Aires");
  });

  it("el staff ve lo mismo; un usuario sin membresía recibe todo en cero", async () => {
    const e = await cargarMetricas(base.db, ctx(base.staff, base.negocio), {
      mes: "2026-03",
      ahora: AHORA,
    });
    expect(e.ingresos.actual).toBe(7000);
    const nadie = await cargarMetricas(base.db, ctx(base.otro, base.negocio), {
      mes: "2026-03",
      ahora: AHORA,
    });
    expect(nadie.ingresos).toMatchObject({ actual: 0, anterior: 0 });
    expect(nadie.turnos.total).toBe(0);
    expect(nadie.dejaronDeVenir).toEqual([]);
  });

  it("el otro negocio ve solo lo suyo", async () => {
    const m = await cargarMetricas(base.db, ctx(base.otro, base.negocio2), {
      mes: "2026-03",
      ahora: AHORA,
    });
    expect(m.ingresos.actual).toBe(999_999);
    expect(m.dejaronDeVenir).toEqual([]);
  });

  it("mes anterior sin datos: anterior 0 y sin porcentaje (se muestra «sin datos del mes anterior»)", async () => {
    const m = await cargarMetricas(base.db, ctx(base.owner, base.negocio), {
      mes: "2026-02",
      ahora: AHORA,
    });
    expect(m.ingresos).toMatchObject({ actual: 3000, anterior: 0 });
    expect(m.ingresos.variacion.porcentaje).toBeNull();
  });

  it("un mes inválido o futuro cae al mes actual", async () => {
    for (const mes of ["2099-01", "x", undefined]) {
      const m = await cargarMetricas(base.db, ctx(base.owner, base.negocio), { mes, ahora: AHORA });
      expect(m.mes).toBe("2026-03");
    }
  });

  it("clientes que dejaron de venir: con nombre y turnos, sin los borrados ni los de otro negocio", async () => {
    // Ana: turnos en febrero y marzo (<60 días) → no; Beto tiene uno futuro → no.
    const sinNadie = await cargarMetricas(base.db, ctx(base.owner, base.negocio), { ahora: AHORA });
    expect(sinNadie.dejaronDeVenir).toEqual([]);
    const m = await cargarMetricas(base.db, ctx(base.owner, base.negocio), {
      ahora: new Date("2026-08-01T15:00:00Z"),
    });
    const ids = m.dejaronDeVenir.map((c) => c.clienteId);
    expect(ids).toContain(ana);
    expect(ids).not.toContain(borrada);
    expect(ids).not.toContain(ajena);
    const a = m.dejaronDeVenir.find((c) => c.clienteId === ana);
    // El nombre viaja como dato sin transformar; la página lo renderiza como texto.
    expect(a).toMatchObject({ nombre: "<b>Ana</b> & Co", turnos: 2 });
    expect(a?.diasSinVenir).toBeGreaterThanOrEqual(60);
  });
});
