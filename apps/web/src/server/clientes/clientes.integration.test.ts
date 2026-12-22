import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BasePrueba, crearBasePrueba } from "../../test-support/base-datos";
import {
  borrarClientePanel,
  contarTurnosFuturosActivos,
  leerClientePanel,
  listarClientesPanel,
  listarTurnosDeCliente,
  mensajeCliente,
  resumenBorrado,
} from "./panel";

let base: BasePrueba;
const AHORA = new Date("2026-03-10T15:00:00Z");
const dia = (n: number) => new Date(AHORA.getTime() + n * 24 * 3600_000);
let ana: string;
let beto: string;
let cami: string; // negocio2
let convAna: string;
let servicio: string;
let profesional: string;

async function turno(negocio: string, cliente: string, inicio: Date, estado: string) {
  const fin = new Date(inicio.getTime() + 30 * 60_000);
  const vence = estado === "pendiente_sena" ? "now() + interval '1 day'" : "null";
  const cancelado = estado === "cancelado" ? "now()" : "null";
  const sena = estado === "pendiente_sena" ? 1000 : 0;
  await base.admin.query(
    `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, cliente_id,
                        inicio, fin, ocupado_hasta, precio, sena_monto, estado, vence_at, cancelado_at)
     values ($1,$2,$3,'Nombre real','+5491100000001',$4,$5,$6,$6,7000,$7,$8,${vence},${cancelado})`,
    [negocio, profesional, servicio, cliente, inicio, fin, sena, estado],
  );
}

beforeAll(async () => {
  base = await crearBasePrueba();
  const cli = async (negocio: string, tel: string, nombre: string) =>
    (
      await base.admin.query(
        "insert into cliente (negocio_id, telefono, nombre) values ($1,$2,$3) returning id",
        [negocio, tel, nombre],
      )
    ).rows[0].id as string;
  ana = await cli(base.negocio, "+5491100000001", "Ana");
  beto = await cli(base.negocio, "+5491100000002", "Beto");
  cami = await cli(base.negocio2, "+5491100000003", "Cami");
  const s = await base.admin.query(
    "insert into servicio (negocio_id, nombre, duracion_min, precio) values ($1,'Corte',30,7000) returning id",
    [base.negocio],
  );
  servicio = s.rows[0].id;
  const p = await base.admin.query(
    "insert into profesional (negocio_id, nombre) values ($1,'Pro') returning id",
    [base.negocio],
  );
  profesional = p.rows[0].id;
  await base.admin.query(
    "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1,$2,$3)",
    [base.negocio, profesional, servicio],
  );
  await turno(base.negocio, ana, dia(2), "reservado");
  await turno(base.negocio, ana, dia(3), "pendiente_sena");
  await turno(base.negocio, ana, dia(-5), "completado");
  await turno(base.negocio, ana, dia(4), "cancelado");
  const cv = await base.admin.query(
    "insert into conversacion (negocio_id, cliente_id, ultimo_mensaje_cliente_at) values ($1,$2,$3) returning id",
    [base.negocio, ana, AHORA],
  );
  convAna = cv.rows[0].id;
  await base.admin.query(
    `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, wa_message_id, creado_at)
     values ($1,$2,'entrante','cliente','texto','hola, soy Ana','wamid.ana-1',$3)`,
    [convAna, base.negocio, AHORA],
  );
}, 30_000);
afterAll(async () => {
  await base?.cerrar();
});

const ctx = (usuarioId: string, negocioId: string) => ({ usuarioId, negocioId });

describe("clientes del panel", () => {
  it("lista los clientes del negocio activo (dueño y staff); busca por nombre o teléfono", async () => {
    for (const u of [base.owner, base.staff]) {
      const l = await listarClientesPanel(base.db, ctx(u, base.negocio), undefined);
      expect(l.map((c) => c.id).sort()).toEqual([ana, beto].sort());
    }
    const b = await listarClientesPanel(base.db, ctx(base.owner, base.negocio), "bet");
    expect(b.map((c) => c.id)).toEqual([beto]);
    expect(
      (await listarClientesPanel(base.db, ctx(base.owner, base.negocio), "%")).map((c) => c.id),
    ).toEqual([]);
  });

  it("otro negocio no ve ni abre clientes ajenos", async () => {
    expect(
      (await listarClientesPanel(base.db, ctx(base.otro, base.negocio2), undefined)).map(
        (c) => c.id,
      ),
    ).toEqual([cami]);
    expect(await leerClientePanel(base.db, ctx(base.otro, base.negocio2), ana)).toBeNull();
    expect(await listarTurnosDeCliente(base.db, ctx(base.otro, base.negocio2), ana)).toEqual([]);
    expect(await leerClientePanel(base.db, ctx(base.otro, base.negocio), ana)).toBeNull();
    expect(await leerClientePanel(base.db, ctx(base.owner, base.negocio), "no-uuid")).toBeNull();
  });

  it("muestra los turnos del cliente con servicio y profesional, del más nuevo al más viejo", async () => {
    const t = await listarTurnosDeCliente(base.db, ctx(base.staff, base.negocio), ana);
    expect(t.map((x) => x.estado)).toEqual([
      "cancelado",
      "pendiente_sena",
      "reservado",
      "completado",
    ]);
    expect(t[0]).toMatchObject({ servicio: "Corte", profesional: "Pro", precio: 7000 });
    expect(await listarTurnosDeCliente(base.db, ctx(base.staff, base.negocio), beto)).toEqual([]);
    expect(await listarTurnosDeCliente(base.db, ctx(base.staff, base.negocio), "no-uuid")).toEqual(
      [],
    );
  });

  it("cuenta los turnos futuros activos (pendiente de seña o reservado, que no empezaron)", async () => {
    const t = await listarTurnosDeCliente(base.db, ctx(base.owner, base.negocio), ana);
    expect(contarTurnosFuturosActivos(t, AHORA)).toBe(2);
    expect(contarTurnosFuturosActivos(t, dia(10))).toBe(0);
  });
});

describe("borrar los datos de un cliente (S9)", () => {
  it("exige confirmación escrita: sin ella no se toca nada", async () => {
    for (const confirmacion of ["", "borrar", "SI", " "]) {
      const r = await borrarClientePanel(base.db, ctx(base.owner, base.negocio), {
        clienteId: ana,
        confirmacion,
        ahora: AHORA,
      });
      expect(r).toEqual({ ok: false, codigo: "sin_confirmacion" });
    }
    const c = await base.admin.query(
      "select telefono, nombre, borrado_at from cliente where id = $1",
      [ana],
    );
    expect(c.rows[0]).toMatchObject({
      telefono: "+5491100000001",
      nombre: "Ana",
      borrado_at: null,
    });
  });

  it("el staff no puede borrar (solo_owner) aunque confirme: nada cambia", async () => {
    const r = await borrarClientePanel(base.db, ctx(base.staff, base.negocio), {
      clienteId: ana,
      confirmacion: "BORRAR",
      ahora: AHORA,
    });
    expect(r).toEqual({ ok: false, codigo: "solo_owner" });
    const c = await base.admin.query("select telefono from cliente where id = $1", [ana]);
    expect(c.rows[0].telefono).toBe("+5491100000001");
    expect(mensajeCliente("solo_owner").texto).toMatch(/dueño/);
  });

  it("el dueño de otro negocio no puede borrar un cliente ajeno", async () => {
    const r = await borrarClientePanel(base.db, ctx(base.otro, base.negocio2), {
      clienteId: ana,
      confirmacion: "BORRAR",
      ahora: AHORA,
    });
    expect(r).toEqual({ ok: false, codigo: "cliente_no_encontrado" });
    const c = await base.admin.query("select telefono from cliente where id = $1", [ana]);
    expect(c.rows[0].telefono).toBe("+5491100000001");
  });

  it("id inválido → id_invalido", async () => {
    expect(
      await borrarClientePanel(base.db, ctx(base.owner, base.negocio), {
        clienteId: "x",
        confirmacion: "BORRAR",
        ahora: AHORA,
      }),
    ).toEqual({ ok: false, codigo: "id_invalido" });
  });

  it("el dueño confirma: borra nombre, teléfono y mensajes; conserva turnos, y avisa de los futuros", async () => {
    const r = await borrarClientePanel(base.db, ctx(base.owner, base.negocio), {
      clienteId: ana,
      confirmacion: " BORRAR ",
      ahora: AHORA,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("no ok");
    expect(r.resultado).toMatchObject({
      yaBorrado: false,
      turnosAnonimizados: 4,
      turnosFuturosActivos: 2,
      mensajesBorrados: 1,
    });

    const c = await base.admin.query(
      "select telefono, nombre, borrado_at from cliente where id = $1",
      [ana],
    );
    expect(c.rows[0]).toMatchObject({ telefono: null, nombre: null });
    expect(c.rows[0].borrado_at).not.toBeNull();
    const t = await base.admin.query(
      "select cliente_nombre, cliente_telefono, estado from turno where cliente_id = $1",
      [ana],
    );
    expect(t.rows).toHaveLength(4);
    expect(
      t.rows.every(
        (x) => x.cliente_nombre === "Cliente eliminado" && x.cliente_telefono === "eliminado",
      ),
    ).toBe(true);
    const m = await base.admin.query(
      "select contenido, wa_message_id from mensaje where conversacion_id = $1",
      [convAna],
    );
    expect(m.rows[0].contenido).toBeNull();
    expect(m.rows[0].wa_message_id).toMatch(/^sha256:/);

    // Ya no aparece en la lista; el otro cliente queda intacto.
    expect(
      (await listarClientesPanel(base.db, ctx(base.owner, base.negocio), undefined)).map(
        (x) => x.id,
      ),
    ).toEqual([beto]);
    expect(
      (await base.admin.query("select telefono from cliente where id = $1", [beto])).rows[0]
        .telefono,
    ).toBe("+5491100000002");

    // Resumen para el dueño: qué se borró y qué se conserva, con la advertencia.
    const resumen = resumenBorrado(r.resultado);
    expect(resumen.borrado.join(" ")).toMatch(/teléfono/);
    expect(resumen.conservado.join(" ")).toMatch(/turnos/i);
    expect(resumen.advertencias.join(" ")).toMatch(/2 turnos/);
    expect(resumen.advertencias.join(" ")).toMatch(/no se cancelaron/i);
  });

  it("repetir el borrado es idempotente y lo dice", async () => {
    const r = await borrarClientePanel(base.db, ctx(base.owner, base.negocio), {
      clienteId: ana,
      confirmacion: "BORRAR",
      ahora: AHORA,
    });
    expect(r).toMatchObject({ ok: true, resultado: { yaBorrado: true, turnosAnonimizados: 0 } });
    if (r.ok) expect(resumenBorrado(r.resultado).borrado.join(" ")).toMatch(/ya estaba borrado/i);
  });
});
