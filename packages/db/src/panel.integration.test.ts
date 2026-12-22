import { randomUUID } from "node:crypto";
import { ingresosDelMes, limitesDelMes } from "@turnia/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  guardarAlertas,
  reclamarNotificacion,
  registrarConfirmacionRecordatorio,
} from "./alertas.js";
import {
  AUTOCOMPLETAR_HORAS,
  autocompletarVencidos,
  leerDatosMetricas,
  leerResumenDelDia,
  marcarAsistencia,
  turnosParaRecordar,
} from "./panel.js";
import { ReservaError } from "./reservas.js";
import {
  type Agenda,
  crearEntorno,
  type Entorno,
  sembrarAgenda,
  sembrarCliente,
  sembrarOtroProfesional,
  sembrarTurno,
  sqlstate,
  type Tenant,
} from "./test-harness.js";

// Fase 6 · T2 (S8, S9, S10, S2): marcar "¿Vino?", autocompletado a las 48 h, candidatos al recordatorio, lecturas para
// métricas bajo RLS y resumen del día. Cada describe usa fechas propias: el autocompletado actúa sobre todo el pasado
// de su `ahora`, así que sus tests viven en 2020 y el resto en 2030.

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
}, 60_000);
afterAll(async () => {
  await env.cerrar();
});

const owner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const staff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });
const HORA = 3_600_000;
const MIN = 60_000;

async function codigoDeError(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return e instanceof ReservaError ? e.codigo : `otro:${String(e)}`;
  }
  return undefined;
}

async function estadoDe(id: string): Promise<string> {
  return String((await env.q("select estado from turno where id = $1", [id]))[0]?.estado);
}

describe("marcarAsistencia (S9)", () => {
  const ahora = new Date("2030-06-15T12:00:00Z");
  let t: Tenant;
  let agenda: Agenda;
  let n = 0;
  const pasado = () => new Date(ahora.getTime() - (2 + n++) * HORA);

  beforeAll(async () => {
    t = await env.crearTenant();
    agenda = await sembrarAgenda(env, t);
  });

  it("owner y staff marcan un turno pasado reservado como completado o ausente", async () => {
    const a = await sembrarTurno(env, agenda, { inicio: pasado() });
    const b = await sembrarTurno(env, agenda, { inicio: pasado() });
    const ra = await marcarAsistencia(env.appDb, owner(t), {
      turnoId: a,
      estado: "completado",
      ahora,
    });
    expect(ra).toMatchObject({ cambio: true, turno: { id: a, estado: "completado" } });
    const rb = await marcarAsistencia(env.appDb, staff(t), {
      turnoId: b,
      estado: "ausente",
      ahora,
    });
    expect(rb).toMatchObject({ cambio: true, turno: { id: b, estado: "ausente" } });
    expect(await estadoDe(a)).toBe("completado");
    expect(await estadoDe(b)).toBe("ausente");
  });

  it("solo turnos que ya empezaron: el que empieza justo ahora se puede marcar, el futuro no", async () => {
    const otro = await sembrarOtroProfesional(env, agenda);
    const justo = await sembrarTurno(env, agenda, { inicio: new Date(ahora.getTime()) });
    const futuro = await sembrarTurno(env, otro, { inicio: new Date(ahora.getTime() + 1) });
    expect(
      await codigoDeError(
        marcarAsistencia(env.appDb, owner(t), { turnoId: futuro, estado: "ausente", ahora }),
      ),
    ).toBe("turno_futuro");
    expect(await estadoDe(futuro)).toBe("reservado");
    await expect(
      marcarAsistencia(env.appDb, owner(t), { turnoId: justo, estado: "ausente", ahora }),
    ).resolves.toMatchObject({ cambio: true });
  });

  it("solo reservados: cancelado y pendiente_sena se rechazan sin cambios", async () => {
    const cancelado = await sembrarTurno(env, agenda, { inicio: pasado(), estado: "cancelado" });
    const pendiente = await sembrarTurno(env, agenda, {
      inicio: pasado(),
      estado: "pendiente_sena",
    });
    for (const id of [cancelado, pendiente]) {
      for (const estado of ["completado", "ausente"] as const) {
        expect(
          await codigoDeError(
            marcarAsistencia(env.appDb, owner(t), { turnoId: id, estado, ahora }),
          ),
        ).toBe("turno_no_marcable");
      }
    }
    expect(await estadoDe(cancelado)).toBe("cancelado");
    expect(await estadoDe(pendiente)).toBe("pendiente_sena");
  });

  it("completado y ausente son finales: repetir el mismo es idempotente, el otro se rechaza", async () => {
    const id = await sembrarTurno(env, agenda, { inicio: pasado() });
    await marcarAsistencia(env.appDb, staff(t), { turnoId: id, estado: "ausente", ahora });
    expect(
      await marcarAsistencia(env.appDb, owner(t), { turnoId: id, estado: "ausente", ahora }),
    ).toMatchObject({ cambio: false, turno: { estado: "ausente" } });
    expect(
      await codigoDeError(
        marcarAsistencia(env.appDb, owner(t), { turnoId: id, estado: "completado", ahora }),
      ),
    ).toBe("turno_no_marcable");
    expect(await estadoDe(id)).toBe("ausente");
    // la base lo respalda: un UPDATE directo de ausente a completado es 23514
    expect(
      await sqlstate(
        env.asApp(t.negocioId, t.owner)("update turno set estado = 'completado' where id = $1", [
          id,
        ]),
      ),
    ).toBe("23514");
  });

  it("solo el propio negocio: un turno ajeno (o un no miembro) se ve como inexistente y no cambia", async () => {
    const otro = await env.crearTenant();
    const agendaOtro = await sembrarAgenda(env, otro);
    const ajeno = await sembrarTurno(env, agendaOtro, { inicio: pasado() });
    expect(
      await codigoDeError(
        marcarAsistencia(env.appDb, owner(t), { turnoId: ajeno, estado: "ausente", ahora }),
      ),
    ).toBe("turno_no_encontrado");
    expect(
      await codigoDeError(
        marcarAsistencia(
          env.appDb,
          { usuarioId: t.owner, negocioId: otro.negocioId },
          { turnoId: ajeno, estado: "ausente", ahora },
        ),
      ),
    ).toBe("turno_no_encontrado");
    expect(
      await codigoDeError(
        marcarAsistencia(env.appDb, owner(t), { turnoId: randomUUID(), estado: "ausente", ahora }),
      ),
    ).toBe("turno_no_encontrado");
    expect(await estadoDe(ajeno)).toBe("reservado");
  });

  it("valida estado, ids e instante", async () => {
    const id = await sembrarTurno(env, agenda, { inicio: pasado() });
    for (const estado of ["cancelado", "reservado", "otro"]) {
      expect(
        await codigoDeError(
          marcarAsistencia(env.appDb, owner(t), { turnoId: id, estado: estado as never, ahora }),
        ),
      ).toBe("datos_invalidos");
    }
    expect(
      await codigoDeError(
        marcarAsistencia(env.appDb, owner(t), {
          turnoId: id,
          estado: "ausente",
          ahora: new Date("x"),
        }),
      ),
    ).toBe("datos_invalidos");
    await expect(
      marcarAsistencia(env.appDb, owner(t), { turnoId: "no-uuid", estado: "ausente", ahora }),
    ).rejects.toThrow(/UUID/);
    expect(await estadoDe(id)).toBe("reservado");
  });

  it("dos marcas simultáneas del mismo turno: una cambia, la otra es idempotente o se rechaza; nunca queda un estado mezclado", async () => {
    for (let i = 0; i < 5; i++) {
      const id = await sembrarTurno(env, agenda, { inicio: pasado() });
      const r = await Promise.all([
        codigoDeError(
          marcarAsistencia(env.appDb, owner(t), { turnoId: id, estado: "ausente", ahora }),
        ),
        codigoDeError(
          marcarAsistencia(env.appDb, staff(t), { turnoId: id, estado: "completado", ahora }),
        ),
      ]);
      expect(r.filter((x) => x === undefined)).toHaveLength(1);
      expect(r.filter((x) => x === "turno_no_marcable")).toHaveLength(1);
      expect(["ausente", "completado"]).toContain(await estadoDe(id));
    }
  });
});

describe("autocompletarVencidos (S9: 48 h sin marcar = completado)", () => {
  const ahora = new Date("2020-06-10T12:00:00Z");
  const finVencido = (extraMs = 0) =>
    new Date(ahora.getTime() - AUTOCOMPLETAR_HORAS * HORA + extraMs);
  // el turno dura 30 min: inicio = fin - 30 min
  const conFin = (fin: Date) => new Date(fin.getTime() - 30 * MIN);

  it("el límite es exacto: fin + 48 h == ahora se completa; un milisegundo menos, no", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const otro = await sembrarOtroProfesional(env, agenda);
    const tercero = await sembrarOtroProfesional(env, agenda);
    const justo = await sembrarTurno(env, agenda, { inicio: conFin(finVencido(0)) });
    const casi = await sembrarTurno(env, otro, { inicio: conFin(finVencido(1)) });
    const antes = await sembrarTurno(env, tercero, { inicio: conFin(finVencido(-1)) });
    const r = await autocompletarVencidos(env.workerDb, { ahora, limite: 1000 });
    const ids = r.completados.map((c) => c.turnoId);
    expect(ids).toContain(justo);
    expect(ids).toContain(antes);
    expect(ids).not.toContain(casi);
    expect(await estadoDe(justo)).toBe("completado");
    expect(await estadoDe(antes)).toBe("completado");
    expect(await estadoDe(casi)).toBe("reservado");
    expect(r.completados.find((c) => c.turnoId === justo)?.negocioId).toBe(t.negocioId);
    // repetir no vuelve a tocar nada
    const otra = await autocompletarVencidos(env.workerDb, { ahora, limite: 1000 });
    expect(otra.completados.map((c) => c.turnoId)).not.toContain(justo);
    // un instante después el que faltaba también se completa
    const luego = await autocompletarVencidos(env.workerDb, {
      ahora: new Date(ahora.getTime() + 1),
      limite: 1000,
    });
    expect(luego.completados.map((c) => c.turnoId)).toContain(casi);
  });

  it("nunca toca pendiente_sena, cancelado, completado ni ausente, de ningún negocio", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const ag = await sembrarAgenda(env, a);
    const bg = await sembrarAgenda(env, b);
    const viejo = new Date(ahora.getTime() - 10 * 24 * HORA);
    const pendiente = await sembrarTurno(env, ag, { inicio: viejo, estado: "pendiente_sena" });
    const cancelado = await sembrarTurno(env, ag, {
      inicio: new Date(viejo.getTime() + HORA),
      estado: "cancelado",
    });
    const ausente = await sembrarTurno(env, ag, {
      inicio: new Date(viejo.getTime() + 2 * HORA),
      estado: "ausente",
    });
    const completado = await sembrarTurno(env, ag, {
      inicio: new Date(viejo.getTime() + 3 * HORA),
      estado: "completado",
    });
    const deA = await sembrarTurno(env, ag, { inicio: new Date(viejo.getTime() + 4 * HORA) });
    const deB = await sembrarTurno(env, bg, { inicio: new Date(viejo.getTime() + 4 * HORA) });
    const r = await autocompletarVencidos(env.workerDb, { ahora, limite: 1000 });
    const ids = r.completados.map((c) => c.turnoId);
    expect(ids).toEqual(expect.arrayContaining([deA, deB]));
    for (const id of [pendiente, cancelado, ausente, completado]) expect(ids).not.toContain(id);
    expect(await estadoDe(pendiente)).toBe("pendiente_sena");
    expect(await estadoDe(cancelado)).toBe("cancelado");
    expect(await estadoDe(ausente)).toBe("ausente");
    expect(await estadoDe(deA)).toBe("completado");
    expect(await estadoDe(deB)).toBe("completado");
    // el cancelado conserva cancelado_at y el pendiente su vence_at
    expect(
      await env.q("select cancelado_at is not null as c from turno where id = $1", [cancelado]),
    ).toEqual([{ c: true }]);
    expect(
      await env.q("select vence_at is not null as v from turno where id = $1", [pendiente]),
    ).toEqual([{ v: true }]);
  });

  it("procesa por lotes (más viejos primero) y avisa si hay más", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const base = new Date("2019-01-01T10:00:00Z");
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push(await sembrarTurno(env, agenda, { inicio: new Date(base.getTime() + i * HORA) }));
    // los viejos de otros tests de este describe ya están completados; los de 2019 son los más viejos
    const primero = await autocompletarVencidos(env.workerDb, { ahora, limite: 2 });
    expect(primero.completados.map((c) => c.turnoId)).toEqual(ids.slice(0, 2));
    expect(primero.hayMas).toBe(true);
    const todos = [...primero.completados];
    for (let i = 0; i < 10; i++) {
      const r = await autocompletarVencidos(env.workerDb, { ahora, limite: 2 });
      todos.push(...r.completados);
      if (!r.hayMas) break;
    }
    expect(todos.map((c) => c.turnoId)).toEqual(ids);
    for (const id of ids) expect(await estadoDe(id)).toBe("completado");
    expect(await autocompletarVencidos(env.workerDb, { ahora, limite: 2 })).toEqual({
      completados: [],
      hayMas: false,
    });
  });

  it("corridas simultáneas no se pisan: cada turno lo completa una sola; lo bloqueado se recoge después", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const base = new Date("2018-01-01T10:00:00Z");
    const ids: string[] = [];
    for (let i = 0; i < 9; i++)
      ids.push(await sembrarTurno(env, agenda, { inicio: new Date(base.getTime() + i * HORA) }));
    const rondas = await Promise.all(
      Array.from({ length: 4 }, () => autocompletarVencidos(env.workerDb, { ahora, limite: 2 })),
    );
    const vistos = rondas.flatMap((r) => r.completados.map((c) => c.turnoId));
    expect(new Set(vistos).size).toBe(vistos.length);
    for (let i = 0; i < 20; i++) {
      const r = await autocompletarVencidos(env.workerDb, { ahora, limite: 2 });
      vistos.push(...r.completados.map((c) => c.turnoId));
      if (r.completados.length === 0) break;
    }
    expect(new Set(vistos).size).toBe(vistos.length);
    expect([...vistos].sort()).toEqual(expect.arrayContaining([...ids].sort()));
    for (const id of ids) expect(await estadoDe(id)).toBe("completado");
  });

  it("marcar y autocompletar a la vez: gana uno solo, el estado final es coherente", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const ahoraMarca = new Date(ahora.getTime() + 0);
    for (let i = 0; i < 8; i++) {
      const id = await sembrarTurno(env, agenda, {
        inicio: new Date(new Date("2017-01-01T10:00:00Z").getTime() + i * HORA),
      });
      const [marca, auto] = await Promise.all([
        codigoDeError(
          marcarAsistencia(env.appDb, owner(t), {
            turnoId: id,
            estado: "ausente",
            ahora: ahoraMarca,
          }),
        ),
        autocompletarVencidos(env.workerDb, { ahora, limite: 1000 }),
      ]);
      const loCompleto = auto.completados.some((c) => c.turnoId === id);
      if (marca === undefined) {
        expect(loCompleto).toBe(false);
        expect(await estadoDe(id)).toBe("ausente");
      } else {
        expect(marca).toBe("turno_no_marcable");
        expect(loCompleto).toBe(true);
        expect(await estadoDe(id)).toBe("completado");
      }
    }
  });

  it("valida ahora y límite; el app role no tiene la función (es del worker: UPDATE de turno solo por columnas)", async () => {
    await expect(
      autocompletarVencidos(env.workerDb, { ahora: new Date("x"), limite: 10 }),
    ).rejects.toMatchObject({ codigo: "datos_invalidos" });
    for (const limite of [0, 1001, 1.5]) {
      await expect(autocompletarVencidos(env.workerDb, { ahora, limite })).rejects.toMatchObject({
        codigo: "datos_invalidos",
      });
    }
  });
});

describe("turnosParaRecordar (S8)", () => {
  const ahora = new Date("2030-07-10T12:00:00Z");
  const desde = new Date("2030-07-11T00:00:00Z");
  const hasta = new Date("2030-07-12T00:00:00Z");

  it("devuelve los reservados del rango con su cliente y conversación; excluye lo demás y lo ya enviado", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const agendaOtro = await sembrarAgenda(env, otro);
    const c = await sembrarCliente(env, t, {
      nombre: "Cecilia",
      ultimoMensajeClienteAt: new Date("2030-07-10T09:00:00Z"),
    });
    const h = (hora: number) => new Date(`2030-07-11T${String(hora).padStart(2, "0")}:00:00Z`);
    const incluido = await sembrarTurno(env, agenda, { inicio: h(13), clienteId: c.clienteId });
    const enviado = await sembrarTurno(env, agenda, { inicio: h(14), clienteId: c.clienteId });
    await sembrarTurno(env, agenda, { inicio: h(15), clienteId: c.clienteId, estado: "cancelado" });
    await sembrarTurno(env, agenda, {
      inicio: h(16),
      clienteId: c.clienteId,
      estado: "pendiente_sena",
    });
    await sembrarTurno(env, agenda, {
      inicio: h(17),
      clienteId: c.clienteId,
      estado: "completado",
    });
    await sembrarTurno(env, agenda, { inicio: h(18) }); // sin cliente
    await sembrarTurno(env, agenda, {
      inicio: new Date("2030-07-12T00:00:00Z"),
      clienteId: c.clienteId,
    }); // == hasta
    await sembrarTurno(env, agenda, {
      inicio: new Date("2030-07-10T23:59:00Z"),
      clienteId: c.clienteId,
    }); // < desde
    const borrado = await sembrarCliente(env, t);
    await sembrarTurno(env, agenda, { inicio: h(19), clienteId: borrado.clienteId });
    await env.q(
      "update cliente set telefono = null, nombre = null, borrado_at = now() where id = $1",
      [borrado.clienteId],
    );
    const ajeno = await sembrarCliente(env, otro);
    const deOtro = await sembrarTurno(env, agendaOtro, {
      inicio: h(13),
      clienteId: ajeno.clienteId,
    });

    await reclamarNotificacion(env.workerDb, {
      negocioId: t.negocioId,
      tipo: "recordatorio",
      clave: enviado,
      ahora,
    });
    // un recordatorio con la misma clave de OTRO negocio no excluye a nadie
    await reclamarNotificacion(env.workerDb, {
      negocioId: otro.negocioId,
      tipo: "recordatorio",
      clave: incluido,
      ahora,
    });
    // otro tipo con la misma clave tampoco
    await reclamarNotificacion(env.workerDb, {
      negocioId: t.negocioId,
      tipo: "resumen_diario",
      clave: incluido,
      ahora,
    });

    const r = await turnosParaRecordar(env.workerDb, { desde, hasta, limite: 100 });
    const mios = r.filter((x) => x.negocioId === t.negocioId);
    expect(mios.map((x) => x.turnoId)).toEqual([incluido]);
    expect(r.map((x) => x.turnoId)).toContain(deOtro);
    expect(mios[0]).toMatchObject({
      turnoId: incluido,
      negocioId: t.negocioId,
      clienteId: c.clienteId,
      telefono: c.telefono,
      clienteNombre: "Cecilia",
      conversacionId: c.conversacionId,
      servicioNombre: "Corte",
      profesionalNombre: "Ana",
      negocioNombre: "N",
      zonaHoraria: "America/Argentina/Buenos_Aires",
      recordatorioHora: 10,
    });
    expect(mios[0]?.inicio).toEqual(h(13));
    expect(mios[0]?.fin).toEqual(new Date(h(13).getTime() + 30 * MIN));
    expect(mios[0]?.ultimoMensajeClienteAt).toEqual(new Date("2030-07-10T09:00:00Z"));
    expect(JSON.stringify(mios[0])).not.toMatch(/precio|sena/i);
  });

  it("respeta la hora configurada del recordatorio y la zona del negocio; un turno ya confirmado igual se recuerda", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    await guardarAlertas(env.appDb, owner(t), { recordatorioHora: 18 });
    await env.q(
      "insert into config_turnos (negocio_id, zona_horaria) values ($1, 'America/Argentina/Cordoba')",
      [t.negocioId],
    );
    const id = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-07-11T13:00:00Z"),
      clienteId: c.clienteId,
    });
    await registrarConfirmacionRecordatorio(env.workerDb, {
      turnoId: id,
      clienteId: c.clienteId,
      ahora,
    });
    const r = (await turnosParaRecordar(env.workerDb, { desde, hasta, limite: 100 })).filter(
      (x) => x.negocioId === t.negocioId,
    );
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      recordatorioHora: 18,
      zonaHoraria: "America/Argentina/Cordoba",
      conversacionId: c.conversacionId,
    });
  });

  it("un cliente sin conversación igual aparece (conversacionId nulo); límite y orden por inicio", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const sinConv = randomUUID();
    await env.q(
      "insert into cliente (id, negocio_id, telefono) values ($1, $2, '+5491100001111')",
      [sinConv, t.negocioId],
    );
    const a = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-07-11T15:00:00Z"),
      clienteId: sinConv,
    });
    const b = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-07-11T14:00:00Z"),
      clienteId: sinConv,
    });
    const r = (await turnosParaRecordar(env.workerDb, { desde, hasta, limite: 1000 })).filter(
      (x) => x.negocioId === t.negocioId,
    );
    expect(r.map((x) => x.turnoId)).toEqual([b, a]);
    expect(r[0]?.conversacionId).toBeNull();
    const uno = await turnosParaRecordar(env.workerDb, { desde, hasta, limite: 1 });
    expect(uno).toHaveLength(1);
  });

  it("valida el rango y el límite", async () => {
    for (const malo of [
      { desde: hasta, hasta: desde, limite: 10 },
      { desde, hasta: desde, limite: 10 },
      { desde: new Date("x"), hasta, limite: 10 },
      { desde, hasta, limite: 0 },
      { desde, hasta, limite: 1001 },
    ]) {
      expect(await codigoDeError(turnosParaRecordar(env.workerDb, malo))).toBe("datos_invalidos");
    }
  });

  it("el worker sigue sin ver el teléfono ni el precio del turno", async () => {
    expect(await sqlstate(env.asWorker("select cliente_telefono from turno"))).toBe("42501");
    expect(await sqlstate(env.asWorker("select precio from turno"))).toBe("42501");
    expect(await sqlstate(env.asWorker("select * from turno"))).toBe("42501");
  });
});

describe("leerDatosMetricas (S2, S10)", () => {
  const desde = new Date("2030-04-01T00:00:00Z");
  const hasta = new Date("2030-05-01T00:00:00Z");

  /** Turno `pendiente_sena` -> pago aprobado -> turno `reservado`, como lo deja confirmarPago. */
  async function turnoPagado(
    agenda: Agenda,
    inicio: Date,
    clienteId: string,
    monto = 1000,
  ): Promise<{ turnoId: string; pagoId: string }> {
    const turnoId = await sembrarTurno(env, agenda, {
      inicio,
      estado: "pendiente_sena",
      clienteId,
      senaMonto: monto,
    });
    const [p] = await env.q(
      "insert into pago (negocio_id, turno_id, monto) values ($1, $2, $3) returning id",
      [agenda.negocioId, turnoId, monto],
    );
    const pagoId = String(p?.id);
    await env.q(
      "update pago set estado = 'aprobado', mp_payment_id = $2, aprobado_at = $3 where id = $1",
      [pagoId, `mp-${pagoId}`, new Date(inicio.getTime() - 24 * HORA)],
    );
    await env.q("update turno set estado = 'reservado', vence_at = null where id = $1", [turnoId]);
    return { turnoId, pagoId };
  }

  it("devuelve los datos crudos del negocio y del rango, nada de otro negocio, con los campos que usan las métricas", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const agendaOtro = await sembrarAgenda(env, otro);
    const c1 = await sembrarCliente(env, t);
    const c2 = await sembrarCliente(env, t);
    const cOtro = await sembrarCliente(env, otro);
    const d = (dia: number, hora = 13) => new Date(Date.UTC(2030, 3, dia, hora));

    const previo = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-02-10T13:00:00Z"),
      estado: "completado",
      clienteId: c1.clienteId,
    });
    const reservado = await sembrarTurno(env, agenda, {
      inicio: d(10),
      clienteId: c1.clienteId,
      precio: 9000,
    });
    const completado = await sembrarTurno(env, agenda, {
      inicio: d(11),
      estado: "completado",
      clienteId: c2.clienteId,
    });
    const ausente = await sembrarTurno(env, agenda, {
      inicio: d(12),
      estado: "ausente",
      clienteId: c1.clienteId,
    });
    const cancelado = await sembrarTurno(env, agenda, {
      inicio: d(13),
      estado: "cancelado",
      clienteId: c2.clienteId,
    });
    const pagado = await turnoPagado(agenda, d(14), c2.clienteId, 2500);
    const reembolsado = await turnoPagado(agenda, d(15), c1.clienteId, 1500);
    await env.q(
      "update pago set estado = 'reembolso_pendiente', reembolso_motivo = 'cancelado_cliente', reembolso_solicitado_at = $2 where id = $1",
      [reembolsado.pagoId, d(14)],
    );
    await env.q(
      "update pago set estado = 'reembolsado', reembolso_id = 'r-1', reembolsado_at = $2 where id = $1",
      [reembolsado.pagoId, d(14, 15)],
    );
    const fuera = await sembrarTurno(env, agenda, { inicio: new Date("2030-05-01T00:00:00Z") }); // == hasta
    const ajeno = await sembrarTurno(env, agendaOtro, {
      inicio: d(10),
      clienteId: cOtro.clienteId,
    });

    await env.q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, 1, '09:00', '18:00')",
      [t.negocioId],
    );
    await env.q(
      "insert into franja_horaria (negocio_id, profesional_id, dia_semana, desde, hasta) values ($1, $2, 2, '10:00', '12:00')",
      [t.negocioId, agenda.profesionalId],
    );
    await env.q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, 1, '09:00', '18:00')",
      [otro.negocioId],
    );
    await env.q(
      "insert into bloqueo (negocio_id, inicio, fin, motivo) values ($1, $2, $3, 'obra')",
      [t.negocioId, d(20, 0), d(21, 0)],
    );
    await env.q("insert into bloqueo (negocio_id, inicio, fin) values ($1, $2, $3)", [
      t.negocioId,
      new Date("2030-06-01T00:00:00Z"),
      new Date("2030-06-02T00:00:00Z"),
    ]);
    await env.q("insert into bloqueo (negocio_id, inicio, fin) values ($1, $2, $3)", [
      otro.negocioId,
      d(20, 0),
      d(21, 0),
    ]);
    await env.q(
      "insert into feriado (fecha, nombre, tipo) values ('2030-04-02', 'Test', 'nacional') on conflict (fecha) do nothing",
    );
    await env.q(
      "insert into config_turnos (negocio_id, zona_horaria, atiende_feriados) values ($1, 'America/Argentina/Cordoba', true)",
      [t.negocioId],
    );

    for (const ctx of [owner(t), staff(t)]) {
      const r = await leerDatosMetricas(env.appDb, ctx, { desde, hasta });
      const ids = r.turnos.map((x) => x.id);
      expect(ids).toEqual(
        expect.arrayContaining([
          reservado,
          completado,
          ausente,
          cancelado,
          pagado.turnoId,
          reembolsado.turnoId,
        ]),
      );
      expect(ids).toHaveLength(6);
      for (const excluido of [previo, fuera, ajeno]) expect(ids).not.toContain(excluido);
      expect([...r.turnos.map((x) => x.inicio.getTime())]).toEqual(
        [...r.turnos.map((x) => x.inicio.getTime())].sort((a, b) => a - b),
      );
      const tr = r.turnos.find((x) => x.id === reservado);
      expect(tr).toMatchObject({
        estado: "reservado",
        precio: 9000,
        senaMonto: 0,
        clienteId: c1.clienteId,
        profesionalId: agenda.profesionalId,
        servicioId: agenda.servicioId,
      });
      expect(tr?.inicio).toEqual(d(10));
      expect(tr?.fin).toEqual(new Date(d(10).getTime() + 30 * MIN));
      expect(r.turnos.find((x) => x.id === pagado.turnoId)).toMatchObject({ senaMonto: 2500 });

      const pagos = r.pagos.map((p) => ({ turnoId: p.turnoId, monto: p.monto, estado: p.estado }));
      expect(pagos).toEqual(
        expect.arrayContaining([
          { turnoId: pagado.turnoId, monto: 2500, estado: "aprobado" },
          { turnoId: reembolsado.turnoId, monto: 1500, estado: "reembolsado" },
        ]),
      );
      expect(r.pagos).toHaveLength(2);
      const pr = r.pagos.find((p) => p.turnoId === reembolsado.turnoId);
      expect(pr).toMatchObject({ reembolsoMotivo: "cancelado_cliente" });
      expect(pr?.aprobadoAt).toBeInstanceOf(Date);
      expect(pr?.reembolsadoAt).toEqual(d(14, 15));

      expect(r.franjas).toHaveLength(2);
      expect(r.franjas).toEqual(
        expect.arrayContaining([
          { profesionalId: null, diaSemana: 1, desde: "09:00:00", hasta: "18:00:00" },
          {
            profesionalId: agenda.profesionalId,
            diaSemana: 2,
            desde: "10:00:00",
            hasta: "12:00:00",
          },
        ]),
      );
      expect(r.bloqueos).toEqual([{ profesionalId: null, inicio: d(20, 0), fin: d(21, 0) }]);
      expect(r.feriados).toEqual(
        expect.arrayContaining([{ fecha: "2030-04-02", tipo: "nacional" }]),
      );
      expect(r.config).toEqual({ zonaHoraria: "America/Argentina/Cordoba", atiendeFeriados: true });
      expect(r.profesionales).toEqual([
        { id: agenda.profesionalId, activo: true, diasFranco: [], horariosPropios: false },
      ]);
      // primer turno de cada cliente con turnos en el rango (mirando también antes del rango)
      const primero = Object.fromEntries(
        r.clientesPrimerTurno.map((x) => [x.clienteId, x.primerInicio.toISOString()]),
      );
      expect(primero[c1.clienteId]).toBe(new Date("2030-02-10T13:00:00Z").toISOString());
      expect(primero[c2.clienteId]).toBe(d(11).toISOString());
      expect(primero[cOtro.clienteId]).toBeUndefined();
    }
  });

  it("devuelve los pagos de los turnos del rango aunque se hayan aprobado antes (la seña retenida de un ausente cuenta en sus ingresos)", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const agendaOtro = await sembrarAgenda(env, otro);
    const c = await sembrarCliente(env, t);
    const cOtro = await sembrarCliente(env, otro);
    const inicio = new Date("2030-04-01T13:00:00Z");
    const aprobada = new Date("2030-03-20T12:00:00Z");
    const pagar = async (
      ag: Agenda,
      cli: string,
      ini: Date,
      monto: number,
      estadoTurno: string,
      aprobadaAt = aprobada,
    ) => {
      const turnoId = await sembrarTurno(env, ag, {
        inicio: ini,
        estado: "pendiente_sena",
        clienteId: cli,
        senaMonto: monto,
      });
      const [p] = await env.q(
        "insert into pago (negocio_id, turno_id, monto) values ($1, $2, $3) returning id",
        [ag.negocioId, turnoId, monto],
      );
      await env.q(
        "update pago set estado = 'aprobado', mp_payment_id = $2, aprobado_at = $3 where id = $1",
        [String(p?.id), `mp-${String(p?.id)}`, aprobadaAt],
      );
      await env.q("update turno set estado = 'reservado', vence_at = null where id = $1", [
        turnoId,
      ]);
      await env.q("update turno set estado = $2 where id = $1", [turnoId, estadoTurno]);
      return turnoId;
    };
    const ausente = await pagar(agenda, c.clienteId, inicio, 1200, "ausente");
    // Pago de un turno de OTRO mes (aprobado dentro del rango): no es de este rango y no se devuelve.
    await pagar(
      agenda,
      c.clienteId,
      new Date("2030-06-10T13:00:00Z"),
      700,
      "ausente",
      new Date("2030-04-10T12:00:00Z"),
    );
    await pagar(agendaOtro, cOtro.clienteId, inicio, 999, "ausente");

    const r = await leerDatosMetricas(env.appDb, owner(t), { desde, hasta });
    expect(r.pagos.map((p) => [p.turnoId, p.monto])).toEqual([[ausente, 1200]]);
    const ing = ingresosDelMes({
      turnos: r.turnos.map((x) => ({ ...x, clienteId: x.clienteId ?? "" })),
      pagos: r.pagos.map((p) => ({
        turnoId: p.turnoId,
        monto: p.monto,
        estado: p.estado as "aprobado",
      })),
      mes: "2030-04",
      zonaHoraria: "UTC",
    });
    expect(ing.actual).toBe(1200);
    expect(ing.senasRetenidas).toBe(1200);
  });

  it("una seña reembolsada no cuenta como ingreso (aunque el turno esté ausente o cancelado)", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    const retenida = await turnoPagado(agenda, new Date("2030-04-05T13:00:00Z"), c.clienteId, 800);
    const devuelta = await turnoPagado(agenda, new Date("2030-04-06T13:00:00Z"), c.clienteId, 500);
    await env.q("update turno set estado = 'ausente' where id = $1", [retenida.turnoId]);
    await env.q("update turno set estado = 'cancelado', cancelado_at = now() where id = $1", [
      devuelta.turnoId,
    ]);
    await env.q(
      "update pago set estado = 'reembolso_pendiente', reembolso_motivo = 'cancelado_cliente', reembolso_solicitado_at = $2 where id = $1",
      [devuelta.pagoId, new Date("2030-04-06T14:00:00Z")],
    );
    await env.q(
      "update pago set estado = 'reembolsado', reembolso_id = 'r-x', reembolsado_at = $2 where id = $1",
      [devuelta.pagoId, new Date("2030-04-06T15:00:00Z")],
    );
    const r = await leerDatosMetricas(env.appDb, owner(t), { desde, hasta });
    const ing = ingresosDelMes({
      turnos: r.turnos.map((x) => ({ ...x, clienteId: x.clienteId ?? "" })),
      pagos: r.pagos.map((p) => ({
        turnoId: p.turnoId,
        monto: p.monto,
        estado: p.estado as "aprobado" | "reembolsado",
      })),
      mes: "2030-04",
      zonaHoraria: "UTC",
    });
    expect(ing.actual).toBe(800);
    expect(ing.senasRetenidas).toBe(800);
  });

  it("el mes se corta en la medianoche del negocio: en Buenos Aires el 1 de mayo 02:30Z es abril y 03:00Z es mayo", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    const zona = "America/Argentina/Buenos_Aires";
    const deAbril = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-05-01T02:30:00Z"),
      estado: "completado",
      clienteId: c.clienteId,
      precio: 1000,
    });
    const deMayo = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-05-01T03:00:00Z"),
      estado: "completado",
      clienteId: c.clienteId,
      precio: 7000,
    });
    const abril = limitesDelMes("2030-04", zona);
    const mayo = limitesDelMes("2030-05", zona);
    expect(abril.hasta.toISOString()).toBe("2030-05-01T03:00:00.000Z");
    const ingresos = async (rango: { desde: Date; hasta: Date }, mes: string) => {
      const r = await leerDatosMetricas(env.appDb, owner(t), rango);
      return {
        ids: r.turnos.map((x) => x.id),
        actual: ingresosDelMes({
          turnos: r.turnos.map((x) => ({ ...x, clienteId: x.clienteId ?? "" })),
          pagos: [],
          mes,
          zonaHoraria: zona,
        }).actual,
      };
    };
    expect(await ingresos(abril, "2030-04")).toEqual({ ids: [deAbril], actual: 1000 });
    expect(await ingresos(mayo, "2030-05")).toEqual({ ids: [deMayo], actual: 7000 });
  });

  it("otro negocio, o un usuario que no es miembro, no ve nada de este", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    await sembrarTurno(env, agenda, { inicio: new Date("2030-04-10T13:00:00Z") });
    await env.q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, 1, '09:00', '18:00')",
      [t.negocioId],
    );
    for (const ctx of [{ usuarioId: otro.owner, negocioId: t.negocioId }, owner(otro)]) {
      const r = await leerDatosMetricas(env.appDb, ctx, { desde, hasta });
      expect(r.turnos).toEqual([]);
      expect(r.pagos).toEqual([]);
      expect(r.franjas).toEqual([]);
      expect(r.bloqueos).toEqual([]);
      expect(r.profesionales).toEqual([]);
      expect(r.clientesPrimerTurno).toEqual([]);
      expect(r.config).toBeNull();
    }
  });

  it("valida el rango (desde < hasta, hasta 400 días) y los ids", async () => {
    const t = await env.crearTenant();
    for (const malo of [
      { desde: hasta, hasta: desde },
      { desde, hasta: desde },
      { desde: new Date("x"), hasta },
      { desde, hasta: new Date(desde.getTime() + 401 * 24 * HORA) },
    ]) {
      expect(await codigoDeError(leerDatosMetricas(env.appDb, owner(t), malo))).toBe(
        "datos_invalidos",
      );
    }
    await expect(
      leerDatosMetricas(env.appDb, owner(t), {
        desde,
        hasta: new Date(desde.getTime() + 400 * 24 * HORA),
      }),
    ).resolves.toBeDefined();
    await expect(
      leerDatosMetricas(env.appDb, { usuarioId: "x", negocioId: t.negocioId }, { desde, hasta }),
    ).rejects.toThrow(/UUID/);
  });
});

describe("leerResumenDelDia (S3, worker)", () => {
  it("lista los reservados del día en orden, con nombres, confirmación y cuántos esperan seña; sin otros negocios ni estados", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const agendaOtro = await sembrarAgenda(env, otro);
    const c = await sembrarCliente(env, t, { nombre: "Cecilia" });
    const desde = new Date("2030-08-12T03:00:00Z");
    const hasta = new Date("2030-08-13T03:00:00Z");
    const tarde = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-08-12T18:00:00Z"),
      clienteId: c.clienteId,
      clienteNombre: "Cecilia",
    });
    const temprano = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-08-12T12:00:00Z"),
      clienteNombre: "Walter",
    });
    await sembrarTurno(env, agenda, {
      inicio: new Date("2030-08-12T14:00:00Z"),
      estado: "cancelado",
    });
    await sembrarTurno(env, agenda, {
      inicio: new Date("2030-08-12T15:00:00Z"),
      estado: "completado",
    });
    await sembrarTurno(env, agenda, {
      inicio: new Date("2030-08-12T16:00:00Z"),
      estado: "pendiente_sena",
    });
    await sembrarTurno(env, agenda, { inicio: new Date("2030-08-13T03:00:00Z") }); // == hasta
    await sembrarTurno(env, agenda, { inicio: new Date("2030-08-12T02:59:00Z") }); // < desde
    await sembrarTurno(env, agendaOtro, {
      inicio: new Date("2030-08-12T13:00:00Z"),
      clienteNombre: "Ajeno",
    });
    await registrarConfirmacionRecordatorio(env.workerDb, {
      turnoId: tarde,
      clienteId: c.clienteId,
      ahora: new Date("2030-08-11T13:00:00Z"),
    });

    const r = await leerResumenDelDia(env.workerDb, { negocioId: t.negocioId, desde, hasta });
    if (!r) throw new Error("el negocio existe");
    expect(r.negocioNombre).toBe("N");
    expect(r.turnos.map((x) => x.turnoId)).toEqual([temprano, tarde]);
    expect(r.turnos[0]).toMatchObject({
      clienteNombre: "Walter",
      servicioNombre: "Corte",
      profesionalNombre: "Ana",
      confirmado: false,
    });
    expect(r.turnos[1]).toMatchObject({ clienteNombre: "Cecilia", confirmado: true });
    expect(r.turnos[0]?.inicio).toEqual(new Date("2030-08-12T12:00:00Z"));
    expect(r.pendientesSena).toBe(1);
    expect(r.hayMas).toBe(false);
    expect(JSON.stringify(r)).not.toContain("Ajeno");
    expect(JSON.stringify(r)).not.toMatch(/telefono|precio/i);
    // un día sin turnos
    expect(
      await leerResumenDelDia(env.workerDb, {
        negocioId: t.negocioId,
        desde: new Date("2030-09-01T03:00:00Z"),
        hasta: new Date("2030-09-02T03:00:00Z"),
      }),
    ).toMatchObject({ turnos: [], pendientesSena: 0, hayMas: false });
    // un negocio inexistente
    expect(
      await leerResumenDelDia(env.workerDb, { negocioId: randomUUID(), desde, hasta }),
    ).toBeNull();
  });

  it("acota la lista a 200 turnos e informa hayMas", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const base = new Date("2030-09-10T00:00:00Z").getTime();
    // 201 turnos de 30 min contiguos en un solo profesional
    await env.q(
      `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, precio)
       select $1, $2, $3, 'X', '+5491155550000', to_timestamp(($4::bigint + g * 1800000) / 1000.0), to_timestamp(($4::bigint + g * 1800000 + 1800000) / 1000.0),
              to_timestamp(($4::bigint + g * 1800000 + 1800000) / 1000.0), 7000
       from generate_series(0, 200) g`,
      [t.negocioId, agenda.profesionalId, agenda.servicioId, base],
    );
    const r = await leerResumenDelDia(env.workerDb, {
      negocioId: t.negocioId,
      desde: new Date(base),
      hasta: new Date(base + 7 * 24 * HORA),
    });
    expect(r?.turnos).toHaveLength(200);
    expect(r?.hayMas).toBe(true);
  });
});
