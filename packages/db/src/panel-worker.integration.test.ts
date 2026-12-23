import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reclamarNotificacion } from "./alertas.js";
import { turnosParaRecordar } from "./panel.js";
import {
  asegurarConversacionDeCliente,
  listarCancelacionesParaAlertar,
  listarSenasParaAlertar,
  ultimoMensajeDeTelefono,
} from "./panel-worker.js";
import { cancelarTurno, reprogramarTurno } from "./reservas.js";
import {
  crearEntorno,
  type Entorno,
  sembrarAgenda,
  sembrarCliente,
  sembrarTurno,
  type Tenant,
} from "./test-harness.js";

// Fase 6 · T4 (S3, S6, S8): lecturas del worker para las alertas al dueño y los recordatorios.

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
}, 60_000);
afterAll(async () => {
  await env.cerrar();
});

const HORA = 3_600_000;
const owner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });

async function alertasVerificadas(t: Tenant, extra = "") {
  await env.q(
    `insert into alertas_negocio (negocio_id, celular_dueno, celular_verificado_at ${extra ? `, ${extra.split("=")[0]}` : ""})
     values ($1, '+5491100001111', now() ${extra ? `, ${extra.split("=")[1]}` : ""})
     on conflict (negocio_id) do update set celular_dueno = excluded.celular_dueno`,
    [t.negocioId],
  );
  await env.q("update alertas_negocio set celular_verificado_at = now() where negocio_id = $1", [
    t.negocioId,
  ]);
}

/**
 * Un turno con seña que recorre los estados reales: nace `pendiente_sena` con su pago pendiente, el pago se aprueba y el turno
 * queda `reservado`; `hasta` lo lleva además a un reembolso en curso o hecho (el turno sigue `reservado`).
 */
async function sembrarTurnoConPago(
  t: Tenant,
  agenda: Awaited<ReturnType<typeof sembrarAgenda>>,
  clienteId: string,
  o: {
    inicio: Date;
    aprobadoAt: Date;
    hasta?: "aprobado" | "reembolso_pendiente" | "reembolsado";
    monto?: number;
    creadoAt?: Date;
  },
): Promise<{ turnoId: string; pagoId: string }> {
  const monto = o.monto ?? 1000;
  const turnoId = await sembrarTurno(env, agenda, {
    inicio: o.inicio,
    clienteId,
    estado: "pendiente_sena",
    senaMonto: monto,
    ...(o.creadoAt ? { creadoAt: o.creadoAt } : {}),
  });
  const [p] = await env.q(
    "insert into pago (negocio_id, turno_id, monto) values ($1, $2, $3) returning id",
    [t.negocioId, turnoId, monto],
  );
  const pagoId = p?.id as string;
  await env.q(
    "update pago set estado = 'aprobado', mp_payment_id = $2, aprobado_at = $3 where id = $1",
    [pagoId, `mp-${randomUUID()}`, o.aprobadoAt],
  );
  await env.q("update turno set estado = 'reservado', vence_at = null where id = $1", [turnoId]);
  const hasta = o.hasta ?? "aprobado";
  if (hasta !== "aprobado") {
    await env.q(
      "update pago set estado = 'reembolso_pendiente', reembolso_motivo = 'cancelado_negocio', reembolso_solicitado_at = now() where id = $1",
      [pagoId],
    );
  }
  if (hasta === "reembolsado") {
    await env.q(
      "update pago set estado = 'reembolsado', reembolso_id = 'rf-1', reembolsado_at = now() where id = $1",
      [pagoId],
    );
  }
  return { turnoId, pagoId };
}

/** Cancela un turno reservado como lo hace `cancelarTurno` (estado, instante y quién). */
async function marcarCancelado(turnoId: string, por: string, cuando: Date) {
  await env.q(
    "update turno set estado = 'cancelado', cancelado_at = $2, cancelado_por = $3, cancelado_estado_previo = 'reservado' where id = $1",
    [turnoId, cuando, por],
  );
}

describe("turnosParaRecordar: reservadoEn y paginación", () => {
  it("reservadoEn es el más tardío entre la creación del turno y la aprobación de su seña", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    const sin = await sembrarTurno(env, agenda, {
      inicio: new Date("2031-03-11T15:00:00Z"),
      clienteId: c.clienteId,
      creadoAt: new Date("2031-03-01T10:00:00Z"),
    });
    const { turnoId: con } = await sembrarTurnoConPago(t, agenda, c.clienteId, {
      inicio: new Date("2031-03-11T16:00:00Z"),
      aprobadoAt: new Date("2031-03-02T10:00:00Z"),
      creadoAt: new Date("2031-03-01T10:00:00Z"),
    });
    // un turno reprogramado: nace después de la aprobación de la seña que hereda
    const { turnoId: nuevo } = await sembrarTurnoConPago(t, agenda, c.clienteId, {
      inicio: new Date("2031-03-11T17:00:00Z"),
      aprobadoAt: new Date("2031-03-02T10:00:00Z"),
      creadoAt: new Date("2031-03-10T21:00:00Z"),
    });
    const r = await turnosParaRecordar(env.workerDb, {
      desde: new Date("2031-03-11T00:00:00Z"),
      hasta: new Date("2031-03-12T00:00:00Z"),
    });
    const mios = r.filter((x) => x.negocioId === t.negocioId);
    expect(mios.map((x) => [x.turnoId, x.reservadoEn.toISOString()])).toEqual([
      [sin, "2031-03-01T10:00:00.000Z"],
      [con, "2031-03-02T10:00:00.000Z"],
      [nuevo, "2031-03-10T21:00:00.000Z"],
    ]);
  });

  it("`despues` sigue desde la última fila de la página anterior, sin repetir ni saltear", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(
        await sembrarTurno(env, agenda, {
          inicio: new Date(`2031-04-11T1${i}:00:00Z`),
          clienteId: c.clienteId,
        }),
      );
    }
    const rango = {
      desde: new Date("2031-04-11T00:00:00Z"),
      hasta: new Date("2031-04-12T00:00:00Z"),
    };
    const vistos: string[] = [];
    let despues: { inicio: Date; turnoId: string } | undefined;
    for (let pagina = 0; pagina < 5; pagina++) {
      const p = (
        await turnosParaRecordar(env.workerDb, {
          ...rango,
          limite: 2,
          ...(despues ? { despues } : {}),
        })
      ).filter((x) => x.negocioId === t.negocioId);
      if (p.length === 0) break;
      vistos.push(...p.map((x) => x.turnoId));
      const ultimo = p[p.length - 1];
      if (!ultimo) break;
      despues = { inicio: ultimo.inicio, turnoId: ultimo.turnoId };
    }
    expect(vistos).toEqual(ids);
  });
});

describe("cancelarTurno / reprogramarTurno guardan quién canceló", () => {
  const ahora = new Date("2031-05-01T12:00:00Z");
  it("cliente, negocio y reprogramación; un pendiente_sena queda marcado como tal", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    await env.q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) select $1, d, '00:00', '24:00' from generate_series(0, 6) d",
      [t.negocioId],
    );
    await env.q("insert into config_turnos (negocio_id) values ($1) on conflict do nothing", [
      t.negocioId,
    ]);
    const c = await sembrarCliente(env, t);
    const mk = (h: number, estado?: "pendiente_sena") =>
      sembrarTurno(env, agenda, {
        inicio: new Date(ahora.getTime() + h * HORA),
        clienteId: c.clienteId,
        ...(estado ? { estado } : {}),
      });
    const a = await mk(48);
    const b = await mk(50);
    const p = await mk(52, "pendiente_sena");
    await cancelarTurno(env.appDb, owner(t), { turnoId: a, ahora, quienCancela: "cliente" });
    await cancelarTurno(env.appDb, owner(t), { turnoId: b, ahora, quienCancela: "negocio" });
    await cancelarTurno(env.appDb, owner(t), { turnoId: p, ahora, quienCancela: "negocio" });
    const filas = await env.q(
      "select id, cancelado_por, cancelado_estado_previo from turno where id = any($1)",
      [[a, b, p]],
    );
    const por = (id: string) => filas.find((f) => f.id === id);
    expect(por(a)).toMatchObject({
      cancelado_por: "cliente",
      cancelado_estado_previo: "reservado",
    });
    expect(por(b)).toMatchObject({
      cancelado_por: "negocio",
      cancelado_estado_previo: "reservado",
    });
    expect(por(p)).toMatchObject({
      cancelado_por: "negocio",
      cancelado_estado_previo: "pendiente_sena",
    });

    const r = await mk(60);
    const nuevo = await reprogramarTurno(env.appDb, owner(t), {
      turnoId: r,
      ahora,
      nuevoInicio: new Date(ahora.getTime() + 70 * HORA),
    });
    expect(nuevo.anterior.id).toBe(r);
    expect((await env.q("select cancelado_por from turno where id = $1", [r]))[0]).toMatchObject({
      cancelado_por: "reprogramacion",
    });
  });

  it("la base rechaza un `cancelado_por` suelto o desconocido", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const id = await sembrarTurno(env, agenda, { inicio: new Date("2031-06-01T10:00:00Z") });
    await expect(
      env.q("update turno set cancelado_por = 'cliente' where id = $1", [id]),
    ).rejects.toThrow();
    await expect(
      env.q(
        "update turno set cancelado_por = 'otro', cancelado_estado_previo = 'reservado' where id = $1",
        [id],
      ),
    ).rejects.toThrow();
  });
});

describe("listarCancelacionesParaAlertar", () => {
  const ahora = new Date("2031-07-01T12:00:00Z");
  const desde = new Date(ahora.getTime() - HORA);

  async function cancelado(
    agenda: Awaited<ReturnType<typeof sembrarAgenda>>,
    clienteId: string,
    por: string,
    previo: string,
    cuando = ahora,
  ) {
    const id = await sembrarTurno(env, agenda, { inicio: cuando, clienteId, estado: "cancelado" });
    await env.q("update turno set cancelado_por = $2, cancelado_estado_previo = $3 where id = $1", [
      id,
      por,
      previo,
    ]);
    return id;
  }

  it("solo cancelaciones de cliente/negocio de un turno reservado, de negocios con la alerta encendida y celular verificado, sin reclamar", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    await alertasVerificadas(t);
    const buena = await cancelado(agenda, c.clienteId, "cliente", "reservado");
    await cancelado(agenda, c.clienteId, "reprogramacion", "reservado");
    await cancelado(agenda, c.clienteId, "negocio", "pendiente_sena");
    await cancelado(agenda, c.clienteId, "cliente", "reservado", new Date(desde.getTime() - 1));
    const reclamada = await cancelado(agenda, c.clienteId, "negocio", "reservado");
    await reclamarNotificacion(env.workerDb, {
      negocioId: t.negocioId,
      tipo: "turno_cancelado",
      clave: reclamada,
      ahora,
    });
    const r = (await listarCancelacionesParaAlertar(env.workerDb, { desde, limite: 100 })).filter(
      (x) => x.negocioId === t.negocioId,
    );
    expect(r.map((x) => x.turnoId)).toEqual([buena]);
    expect(r[0]).toMatchObject({
      canceladoPor: "cliente",
      celular: "+5491100001111",
      clienteNombre: "Cecilia",
      servicioNombre: "Corte",
      pago: null,
    });
  });

  it("negocios sin la alerta, sin celular verificado o de otro negocio no aparecen", async () => {
    const apagada = await env.crearTenant();
    const sinVerificar = await env.crearTenant();
    for (const t of [apagada, sinVerificar]) {
      const agenda = await sembrarAgenda(env, t);
      const c = await sembrarCliente(env, t);
      await cancelado(agenda, c.clienteId, "cliente", "reservado");
    }
    await alertasVerificadas(apagada);
    await env.q("update alertas_negocio set turno_cancelado = false where negocio_id = $1", [
      apagada.negocioId,
    ]);
    await env.q(
      "insert into alertas_negocio (negocio_id, celular_dueno) values ($1, '+5491100002222')",
      [sinVerificar.negocioId],
    );
    const r = await listarCancelacionesParaAlertar(env.workerDb, { desde, limite: 500 });
    expect(
      r.filter((x) => [apagada.negocioId, sinVerificar.negocioId].includes(x.negocioId)),
    ).toEqual([]);
  });

  it("incluye el estado de la seña del turno (retenida, devolviéndose, devuelta)", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    await alertasVerificadas(t);
    const a = await sembrarTurnoConPago(t, agenda, c.clienteId, {
      inicio: ahora,
      aprobadoAt: ahora,
    });
    await marcarCancelado(a.turnoId, "cliente", ahora);
    const b = await sembrarTurnoConPago(t, agenda, c.clienteId, {
      inicio: new Date(ahora.getTime() + 1),
      aprobadoAt: ahora,
      hasta: "reembolsado",
    });
    await marcarCancelado(b.turnoId, "negocio", ahora);
    const retenida = a.turnoId;
    const devuelta = b.turnoId;
    const r = (await listarCancelacionesParaAlertar(env.workerDb, { desde, limite: 100 })).filter(
      (x) => x.negocioId === t.negocioId,
    );
    expect(r.find((x) => x.turnoId === retenida)?.pago).toMatchObject({
      estado: "aprobado",
      monto: 1000,
    });
    expect(r.find((x) => x.turnoId === devuelta)?.pago).toMatchObject({
      estado: "reembolsado",
      monto: 1000,
    });
  });
});

describe("listarSenasParaAlertar", () => {
  const ahora = new Date("2031-08-01T12:00:00Z");
  const desde = new Date(ahora.getTime() - HORA);
  it("señas aprobadas recientes de turnos reservados, con la alerta encendida y sin reclamar", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    await alertasVerificadas(t);
    let n = 0;
    const mk = async (estado: "reservado" | "cancelado", aprobado: Date) => {
      const { turnoId, pagoId } = await sembrarTurnoConPago(t, agenda, c.clienteId, {
        inicio: new Date(new Date("2031-08-05T15:00:00Z").getTime() + n++ * 3_600_000),
        aprobadoAt: aprobado,
        monto: 1500,
      });
      if (estado === "cancelado") await marcarCancelado(turnoId, "cliente", ahora);
      return { turnoId, pagoId };
    };
    const buena = await mk("reservado", ahora);
    await mk("cancelado", ahora);
    await mk("reservado", new Date(desde.getTime() - 1));
    const reclamada = await mk("reservado", ahora);
    await reclamarNotificacion(env.workerDb, {
      negocioId: t.negocioId,
      tipo: "sena_recibida",
      clave: reclamada.pagoId,
      ahora,
    });
    const r = (await listarSenasParaAlertar(env.workerDb, { desde, limite: 100 })).filter(
      (x) => x.negocioId === t.negocioId,
    );
    expect(r.map((x) => x.pagoId)).toEqual([buena.pagoId]);
    expect(r[0]).toMatchObject({ monto: 1500, celular: "+5491100001111", servicioNombre: "Corte" });
  });
});

describe("ultimoMensajeDeTelefono y asegurarConversacionDeCliente", () => {
  it("devuelve cuándo escribió el cliente con ese teléfono (solo en ese negocio) o null", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const ultimo = new Date("2031-09-01T10:00:00Z");
    const c = await sembrarCliente(env, t, { ultimoMensajeClienteAt: ultimo });
    expect(
      await ultimoMensajeDeTelefono(env.workerDb, { negocioId: t.negocioId, telefono: c.telefono }),
    ).toEqual(ultimo);
    expect(
      await ultimoMensajeDeTelefono(env.workerDb, {
        negocioId: otro.negocioId,
        telefono: c.telefono,
      }),
    ).toBeNull();
    expect(
      await ultimoMensajeDeTelefono(env.workerDb, {
        negocioId: t.negocioId,
        telefono: "+5491100009999",
      }),
    ).toBeNull();
  });

  it("crea la conversación de un cliente sin ella, una sola vez aunque se pida en paralelo; null si es de otro negocio o está borrado", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const clienteId = randomUUID();
    await env.q(
      "insert into cliente (id, negocio_id, telefono, nombre) values ($1, $2, '+5491100003333', 'Ana')",
      [clienteId, t.negocioId],
    );
    const ahora = new Date("2031-09-02T10:00:00Z");
    const ids = await Promise.all(
      [1, 2, 3, 4].map(() =>
        asegurarConversacionDeCliente(env.workerDb, { negocioId: t.negocioId, clienteId, ahora }),
      ),
    );
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toEqual(expect.any(String));
    expect(
      await env.q("select 1 from conversacion where cliente_id = $1", [clienteId]),
    ).toHaveLength(1);
    expect(
      await asegurarConversacionDeCliente(env.workerDb, {
        negocioId: otro.negocioId,
        clienteId,
        ahora,
      }),
    ).toBeNull();
    await env.q(
      "update cliente set telefono = null, nombre = null, borrado_at = now() where id = $1",
      [clienteId],
    );
    await env.q("delete from conversacion where cliente_id = $1", [clienteId]);
    expect(
      await asegurarConversacionDeCliente(env.workerDb, {
        negocioId: t.negocioId,
        clienteId,
        ahora,
      }),
    ).toBeNull();
  });
});
