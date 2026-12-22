import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  actualizarNombreCliente,
  borrarCliente,
  CLIENTE_ELIMINADO_NOMBRE,
  CLIENTE_ELIMINADO_TELEFONO,
  ClienteError,
  leerCliente,
  listarClientes,
  obtenerOCrearCliente,
  obtenerOCrearClienteDelNegocio,
} from "./clientes.js";
import { registrarMensajeEntrante } from "./conversaciones.js";
import { reservarConSena } from "./pagos.js";
import { reprogramarTurno, reservarTurno } from "./reservas.js";
import { constraintDe, crearEntorno, type Entorno, sqlstate, type Tenant } from "./test-harness.js";

// Fase 5 · T2 (S9): clientes por negocio, aislados, borrables a pedido (Ley 25.326), y el vínculo turno ↔ cliente.

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
}, 60_000);
afterAll(async () => {
  await env.cerrar();
});

const AHORA = new Date("2031-03-01T12:00:00Z");
const INICIO = new Date("2031-03-03T13:00:00Z"); // 10:00 en Buenos Aires
const tel = () => `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
const ctxOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const ctxStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });
const sha = (s: string) => `sha256:${createHash("sha256").update(s, "utf8").digest("hex")}`;

async function sembrar(t: Tenant, sena: number | null = null) {
  if (sena === null) {
    await env.q("insert into config_turnos (negocio_id) values ($1)", [t.negocioId]);
  } else {
    await env.q(
      "insert into config_turnos (negocio_id, sena_tipo, sena_valor) values ($1, 'fija', $2)",
      [t.negocioId, sena],
    );
  }
  const [s] = await env.q(
    "insert into servicio (negocio_id, nombre, duracion_min, precio) values ($1, 'Corte', 30, 7000) returning id",
    [t.negocioId],
  );
  const [p] = await env.q(
    "insert into profesional (negocio_id, nombre) values ($1, 'Ana') returning id",
    [t.negocioId],
  );
  const servicioId = s?.id as string;
  const profesionalId = p?.id as string;
  await env.q(
    "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
    [t.negocioId, profesionalId, servicioId],
  );
  for (let d = 0; d <= 6; d++) {
    await env.q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '08:00', '20:00')",
      [t.negocioId, d],
    );
  }
  return { servicioId, profesionalId };
}

describe("obtenerOCrearCliente (worker): idempotente y por negocio (S9)", () => {
  it("crea el cliente por su número E.164; repetir devuelve el mismo y completa el nombre sin pisarlo", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const a = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono,
      ahora: AHORA,
    });
    expect(a.creado).toBe(true);
    expect(a.cliente).toMatchObject({ telefono, nombre: null, borradoAt: null });
    expect(a.cliente.ultimoContactoAt).toEqual(AHORA);

    const b = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono,
      nombre: "Cecilia",
      ahora: new Date(AHORA.getTime() + 60_000),
    });
    expect(b.creado).toBe(false);
    expect(b.cliente.id).toBe(a.cliente.id);
    expect(b.cliente.nombre).toBe("Cecilia");
    expect(b.cliente.ultimoContactoAt).toEqual(new Date(AHORA.getTime() + 60_000));

    const c = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono,
      nombre: "Otro nombre",
      ahora: new Date(AHORA.getTime() - 3_600_000),
    });
    expect(c.cliente.nombre).toBe("Cecilia");
    // el último contacto nunca retrocede (reentrega vieja)
    expect(c.cliente.ultimoContactoAt).toEqual(new Date(AHORA.getTime() + 60_000));
    expect(await env.q("select 1 from cliente where negocio_id = $1", [t.negocioId])).toHaveLength(
      1,
    );
  });

  it("rechaza teléfonos que no son E.164 y nombres inválidos sin guardar nada", async () => {
    const t = await env.crearTenant();
    // "5491155550000" (el wa_id de WhatsApp, sin «+») ya no se rechaza: core lo normaliza a "+5491155550000".
    for (const telefono of ["+0123456789", "+54 9 11 5555", "+54911", "", "+5491155550000x"]) {
      await expect(
        obtenerOCrearCliente(env.workerDb, { negocioId: t.negocioId, telefono, ahora: AHORA }),
      ).rejects.toMatchObject({ codigo: "datos_invalidos" });
    }
    await expect(
      obtenerOCrearCliente(env.workerDb, {
        negocioId: t.negocioId,
        telefono: tel(),
        nombre: "x".repeat(101),
        ahora: AHORA,
      }),
    ).rejects.toBeInstanceOf(ClienteError);
    await expect(
      obtenerOCrearCliente(env.workerDb, { negocioId: "no-uuid", telefono: tel(), ahora: AHORA }),
    ).rejects.toThrow();
    expect(await env.q("select 1 from cliente where negocio_id = $1", [t.negocioId])).toHaveLength(
      0,
    );
  });

  it("el mismo número en dos negocios son dos clientes independientes", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const telefono = tel();
    const ca = await obtenerOCrearCliente(env.workerDb, {
      negocioId: a.negocioId,
      telefono,
      nombre: "A",
      ahora: AHORA,
    });
    const cb = await obtenerOCrearCliente(env.workerDb, {
      negocioId: b.negocioId,
      telefono,
      nombre: "B",
      ahora: AHORA,
    });
    expect(ca.cliente.id).not.toBe(cb.cliente.id);
    expect(ca.cliente.nombre).toBe("A");
    expect(cb.cliente.nombre).toBe("B");
  });

  it("10 llamadas simultáneas para un número nuevo crean un solo cliente (exactamente una lo crea)", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const rs = await Promise.all(
      Array.from({ length: 10 }, () =>
        obtenerOCrearCliente(env.workerDb, { negocioId: t.negocioId, telefono, ahora: AHORA }),
      ),
    );
    expect(new Set(rs.map((r) => r.cliente.id)).size).toBe(1);
    expect(rs.filter((r) => r.creado)).toHaveLength(1);
    expect(await env.q("select 1 from cliente where negocio_id = $1", [t.negocioId])).toHaveLength(
      1,
    );
  });

  it("un número de un negocio inexistente no crea nada (FK)", async () => {
    await expect(
      obtenerOCrearCliente(env.workerDb, {
        negocioId: randomUUID(),
        telefono: tel(),
        ahora: AHORA,
      }),
    ).rejects.toBeInstanceOf(ClienteError);
  });
});

describe("clientes desde el panel: miembros leen y escriben solo su negocio", () => {
  it("owner y staff crean, leen, listan y renombran; el otro negocio no ve nada", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const telefono = tel();
    const { cliente, creado } = await obtenerOCrearClienteDelNegocio(env.appDb, ctxStaff(a), {
      telefono,
      nombre: "Cecilia",
      ahora: AHORA,
    });
    expect(creado).toBe(true);
    const otra = await obtenerOCrearClienteDelNegocio(env.appDb, ctxOwner(a), {
      telefono,
      ahora: AHORA,
    });
    expect(otra.cliente.id).toBe(cliente.id);
    expect(otra.creado).toBe(false);

    expect(await leerCliente(env.appDb, ctxOwner(a), cliente.id)).toMatchObject({
      telefono,
      nombre: "Cecilia",
    });
    expect((await listarClientes(env.appDb, ctxStaff(a), {})).map((c) => c.id)).toEqual([
      cliente.id,
    ]);
    await actualizarNombreCliente(env.appDb, ctxStaff(a), {
      clienteId: cliente.id,
      nombre: "Ceci",
    });
    expect((await leerCliente(env.appDb, ctxOwner(a), cliente.id))?.nombre).toBe("Ceci");

    // aislamiento
    expect(await leerCliente(env.appDb, ctxOwner(b), cliente.id)).toBeNull();
    expect(await listarClientes(env.appDb, ctxOwner(b), {})).toEqual([]);
    await expect(
      actualizarNombreCliente(env.appDb, ctxOwner(b), { clienteId: cliente.id, nombre: "Hack" }),
    ).rejects.toMatchObject({ codigo: "cliente_no_encontrado" });
    expect((await leerCliente(env.appDb, ctxOwner(a), cliente.id))?.nombre).toBe("Ceci");
  });

  it("un usuario que no es miembro del negocio activo no ve ni crea clientes (RLS)", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const intruso = { usuarioId: b.owner, negocioId: a.negocioId };
    expect(await listarClientes(env.appDb, intruso, {})).toEqual([]);
    await expect(
      obtenerOCrearClienteDelNegocio(env.appDb, intruso, { telefono: tel(), ahora: AHORA }),
    ).rejects.toBeInstanceOf(ClienteError);
    expect(await env.q("select 1 from cliente where negocio_id = $1", [a.negocioId])).toHaveLength(
      0,
    );
  });
});

describe("cliente: tablas, constraints y grants por rol", () => {
  it("CHECKs y unicidad (aun como admin): E.164, nombre acotado, borrado consistente, único por negocio", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    await env.q("insert into cliente (negocio_id, telefono) values ($1, $2)", [
      t.negocioId,
      telefono,
    ]);
    expect(
      await sqlstate(
        env.q("insert into cliente (negocio_id, telefono) values ($1, $2)", [
          t.negocioId,
          telefono,
        ]),
      ),
    ).toBe("23505");
    expect(
      await sqlstate(
        env.q("insert into cliente (negocio_id, telefono) values ($1, '12345678')", [t.negocioId]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        env.q("insert into cliente (negocio_id, telefono, nombre) values ($1, $2, '')", [
          t.negocioId,
          tel(),
        ]),
      ),
    ).toBe("23514");
    // sin teléfono solo si está borrado, y borrado exige teléfono y nombre nulos
    expect(
      await sqlstate(
        env.q("insert into cliente (negocio_id, telefono) values ($1, null)", [t.negocioId]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        env.q("insert into cliente (negocio_id, telefono, borrado_at) values ($1, $2, now())", [
          t.negocioId,
          tel(),
        ]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        env.q(
          "insert into cliente (negocio_id, telefono, nombre, borrado_at) values ($1, null, 'x', now())",
          [t.negocioId],
        ),
      ),
    ).toBe("23514");
    // varios borrados conviven (telefono NULL no choca)
    await env.q(
      "insert into cliente (negocio_id, telefono, borrado_at) values ($1, null, now()), ($1, null, now())",
      [t.negocioId],
    );
  });

  it("todas las tablas nuevas tienen RLS ENABLE + FORCE", async () => {
    const rows = await env.q(
      `select relname, relrowsecurity, relforcerowsecurity from pg_class
       where relnamespace = 'public'::regnamespace and relname in ('cliente','conversacion','mensaje','wa_cuenta')
       order by 1`,
    );
    expect(rows).toEqual(
      ["cliente", "conversacion", "mensaje", "wa_cuenta"].map((relname) => ({
        relname,
        relrowsecurity: true,
        relforcerowsecurity: true,
      })),
    );
  });

  it("turnia_app: no borra filas; el staff no puede marcar borrado ni cambiar el teléfono; el owner tampoco cambia teléfono a otro número", async () => {
    const t = await env.crearTenant();
    const { cliente } = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono: tel(),
      ahora: AHORA,
    });
    const staff = env.asApp(t.negocioId, t.staff);
    const owner = env.asApp(t.negocioId, t.owner);
    expect(await sqlstate(owner("delete from cliente where id = $1", [cliente.id]))).toBe("42501");
    expect(
      await sqlstate(
        staff("update cliente set borrado_at = now(), telefono = null where id = $1", [cliente.id]),
      ),
    ).toBe("42501");
    expect(
      await sqlstate(
        staff("update cliente set telefono = '+5491100000000' where id = $1", [cliente.id]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        owner("update cliente set telefono = '+5491100000000' where id = $1", [cliente.id]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(staff("update cliente set creado_at = now() where id = $1", [cliente.id])),
    ).toBe("42501");
    expect(
      await sqlstate(
        staff("update cliente set negocio_id = $2 where id = $1", [cliente.id, randomUUID()]),
      ),
    ).toBe("42501");
    expect(
      (await env.q("select telefono, borrado_at from cliente where id = $1", [cliente.id]))[0],
    ).toMatchObject({ telefono: cliente.telefono, borrado_at: null });
    // insertar en otro negocio: RLS
    const otro = await env.crearTenant();
    expect(
      await sqlstate(
        staff("insert into cliente (negocio_id, telefono) values ($1, $2)", [
          otro.negocioId,
          tel(),
        ]),
      ),
    ).toBe("42501");
  });

  it("turnia_worker: lee y crea clientes, no cambia teléfono ni borra, no borra filas", async () => {
    const t = await env.crearTenant();
    const { cliente } = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono: tel(),
      ahora: AHORA,
    });
    expect(
      await env.asWorker("select telefono, nombre from cliente where id = $1", [cliente.id]),
    ).toHaveLength(1);
    expect(
      await sqlstate(
        env.asWorker("update cliente set telefono = null, borrado_at = now() where id = $1", [
          cliente.id,
        ]),
      ),
    ).toBe("42501");
    expect(
      await sqlstate(
        env.asWorker("update cliente set telefono = '+5491100000000' where id = $1", [cliente.id]),
      ),
    ).toBe("42501");
    expect(await sqlstate(env.asWorker("delete from cliente where id = $1", [cliente.id]))).toBe(
      "42501",
    );
    expect(
      await sqlstate(
        env.asWorker(
          "insert into cliente (negocio_id, telefono, borrado_at) values ($1, null, now())",
          [t.negocioId],
        ),
      ),
    ).toBe("42501");
    // sin tenant: el worker cruza negocios solo por columnas de su grant
    await env.asWorker("update cliente set nombre = 'Nuevo' where id = $1", [cliente.id]);
    expect((await env.q("select nombre from cliente where id = $1", [cliente.id]))[0]?.nombre).toBe(
      "Nuevo",
    );
  });
});

describe("turno ↔ cliente (cliente_id opcional)", () => {
  it("reservarTurno con clienteId lo guarda; sin clienteId queda null y todo sigue igual", async () => {
    const t = await env.crearTenant();
    const { servicioId } = await sembrar(t);
    const { cliente } = await obtenerOCrearClienteDelNegocio(env.appDb, ctxOwner(t), {
      telefono: tel(),
      nombre: "Cecilia",
      ahora: AHORA,
    });
    const conLink = await reservarTurno(env.appDb, ctxOwner(t), {
      servicioId,
      profesionalId: "cualquiera",
      inicio: INICIO,
      cliente: { nombre: "Cecilia", telefono: cliente.telefono as string },
      clienteId: cliente.id,
      ahora: AHORA,
    });
    expect(conLink.clienteId).toBe(cliente.id);
    const sinLink = await reservarTurno(env.appDb, ctxOwner(t), {
      servicioId,
      profesionalId: "cualquiera",
      inicio: new Date(INICIO.getTime() + 3_600_000),
      cliente: { nombre: "Walk-in", telefono: "+54 11 5555-0000" },
      ahora: AHORA,
    });
    expect(sinLink.clienteId).toBeNull();
  });

  it("un clienteId de otro negocio, inexistente, mal formado o borrado es cliente_invalido y no reserva", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const { servicioId } = await sembrar(t);
    const ajeno = await obtenerOCrearCliente(env.workerDb, {
      negocioId: otro.negocioId,
      telefono: tel(),
      ahora: AHORA,
    });
    const propio = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono: tel(),
      nombre: "P",
      ahora: AHORA,
    });
    await borrarCliente(env.appDb, ctxOwner(t), { clienteId: propio.cliente.id, ahora: AHORA });
    for (const clienteId of [ajeno.cliente.id, randomUUID(), propio.cliente.id]) {
      await expect(
        reservarTurno(env.appDb, ctxOwner(t), {
          servicioId,
          profesionalId: "cualquiera",
          inicio: INICIO,
          cliente: { nombre: "X", telefono: "+54 11 5555-0000" },
          clienteId,
          ahora: AHORA,
        }),
      ).rejects.toMatchObject({ codigo: "cliente_invalido" });
    }
    await expect(
      reservarTurno(env.appDb, ctxOwner(t), {
        servicioId,
        profesionalId: "cualquiera",
        inicio: INICIO,
        cliente: { nombre: "X", telefono: "+54 11 5555-0000" },
        clienteId: "no-uuid",
        ahora: AHORA,
      }),
    ).rejects.toThrow();
    expect(await env.q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(0);
  });

  it("reprogramar conserva el cliente; la base congela cliente_id y exige el mismo negocio (FK compuesta)", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const { servicioId } = await sembrar(t);
    const { cliente } = await obtenerOCrearClienteDelNegocio(env.appDb, ctxOwner(t), {
      telefono: tel(),
      nombre: "C",
      ahora: AHORA,
    });
    const turno = await reservarTurno(env.appDb, ctxOwner(t), {
      servicioId,
      profesionalId: "cualquiera",
      inicio: INICIO,
      cliente: { nombre: "C", telefono: cliente.telefono as string },
      clienteId: cliente.id,
      ahora: AHORA,
    });
    const r = await reprogramarTurno(env.appDb, ctxOwner(t), {
      turnoId: turno.id,
      nuevoInicio: new Date(INICIO.getTime() + 7_200_000),
      ahora: AHORA,
    });
    expect(r.nuevo.clienteId).toBe(cliente.id);

    const otra = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono: tel(),
      ahora: AHORA,
    });
    expect(
      await constraintDe(
        env.q("update turno set cliente_id = $2 where id = $1", [r.nuevo.id, otra.cliente.id]),
      ),
    ).toBe("turno_inmutable");
    expect(
      await constraintDe(env.q("update turno set cliente_id = null where id = $1", [r.nuevo.id])),
    ).toBe("turno_inmutable");
    const ajeno = await obtenerOCrearCliente(env.workerDb, {
      negocioId: otro.negocioId,
      telefono: tel(),
      ahora: AHORA,
    });
    expect(
      await sqlstate(
        env.q(
          `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, cliente_id,
                              inicio, fin, ocupado_hasta, precio)
           select negocio_id, profesional_id, servicio_id, 'x', 'y', $2, inicio + interval '1 day', fin + interval '1 day',
                  ocupado_hasta + interval '1 day', precio from turno where id = $1`,
          [r.nuevo.id, ajeno.cliente.id],
        ),
      ),
    ).toBe("23503");
  });

  it("el worker puede leer turno.cliente_id pero sigue sin ver el teléfono del turno (el nombre sí desde la Fase 6)", async () => {
    const t = await env.crearTenant();
    const { servicioId } = await sembrar(t);
    const { cliente } = await obtenerOCrearClienteDelNegocio(env.appDb, ctxOwner(t), {
      telefono: tel(),
      ahora: AHORA,
    });
    const turno = await reservarTurno(env.appDb, ctxOwner(t), {
      servicioId,
      profesionalId: "cualquiera",
      inicio: INICIO,
      cliente: { nombre: "C", telefono: cliente.telefono as string },
      clienteId: cliente.id,
      ahora: AHORA,
    });
    expect(
      (await env.asWorker("select cliente_id from turno where id = $1", [turno.id]))[0]?.cliente_id,
    ).toBe(cliente.id);
    // Fase 6: el resumen del día nombra al cliente del turno, así que `cliente_nombre` (solo el nombre) se lee; el teléfono no.
    expect(
      (await env.asWorker("select cliente_nombre from turno where id = $1", [turno.id]))[0]
        ?.cliente_nombre,
    ).toBe("C");
    expect(
      await sqlstate(env.asWorker("select cliente_telefono from turno where id = $1", [turno.id])),
    ).toBe("42501");
    expect(
      await sqlstate(env.asWorker("update turno set cliente_id = null where id = $1", [turno.id])),
    ).toBe("42501");
  });
});

describe("borrarCliente (S9, Ley 25.326): borra lo personal y conserva lo contable", () => {
  it("anonimiza cliente, turnos y mensajes; conserva turnos, pagos y conversación consistentes", async () => {
    const t = await env.crearTenant();
    const { servicioId } = await sembrar(t, 1000);
    const telefono = tel();
    const waId = `wamid.${randomUUID()}`;
    const entrante = await registrarMensajeEntrante(env.workerDb, {
      negocioId: t.negocioId,
      telefono,
      nombre: "Cecilia Pérez",
      waMessageId: waId,
      tipo: "texto",
      contenido: "hola, soy Cecilia, mi DNI es 123",
      ahora: AHORA,
    });
    const { turno, pago } = await reservarConSena(env.appDb, ctxOwner(t), {
      servicioId,
      profesionalId: "cualquiera",
      inicio: INICIO,
      cliente: { nombre: "Cecilia Pérez", telefono },
      clienteId: entrante.clienteId,
      ahora: AHORA,
    });
    expect(pago).not.toBeNull();
    // un cliente vecino que NO se debe tocar
    const vecino = await registrarMensajeEntrante(env.workerDb, {
      negocioId: t.negocioId,
      telefono: tel(),
      nombre: "Vecino",
      waMessageId: `wamid.${randomUUID()}`,
      tipo: "texto",
      contenido: "hola vecino",
      ahora: AHORA,
    });
    const pagoAntes = (await env.q("select * from pago where id = $1", [pago?.id]))[0];
    const turnoAntes = (await env.q("select * from turno where id = $1", [turno.id]))[0];

    const r = await borrarCliente(env.appDb, ctxOwner(t), {
      clienteId: entrante.clienteId,
      ahora: AHORA,
    });
    expect(r).toMatchObject({
      yaBorrado: false,
      turnosAnonimizados: 1,
      turnosFuturosActivos: 1,
      mensajesBorrados: 1,
    });

    // cliente: sin teléfono ni nombre, con la marca de borrado; la fila sigue (los turnos la referencian)
    expect(
      (
        await env.q("select telefono, nombre, borrado_at from cliente where id = $1", [
          entrante.clienteId,
        ])
      )[0],
    ).toEqual({
      telefono: null,
      nombre: null,
      borrado_at: AHORA,
    });
    // turno: nombre y teléfono reemplazados por marcas fijas; el resto igual
    const turnoDespues = (
      await env.q("select * from turno where id = $1", [turno.id])
    )[0] as Record<string, unknown>;
    expect(turnoDespues.cliente_nombre).toBe(CLIENTE_ELIMINADO_NOMBRE);
    expect(turnoDespues.cliente_telefono).toBe(CLIENTE_ELIMINADO_TELEFONO);
    expect({ ...turnoDespues, cliente_nombre: null, cliente_telefono: null }).toEqual({
      ...turnoAntes,
      cliente_nombre: null,
      cliente_telefono: null,
    });
    // pago: idéntico y sigue apuntando al turno
    expect((await env.q("select * from pago where id = $1", [pago?.id]))[0]).toEqual(pagoAntes);
    // mensajes: sin contenido y con el id de WhatsApp irreversible; la fila y el estado se conservan
    const msgs = await env.q(
      "select contenido, wa_message_id, tipo, direccion from mensaje where conversacion_id = $1",
      [entrante.conversacionId],
    );
    expect(msgs).toEqual([
      { contenido: null, wa_message_id: sha(waId), tipo: "texto", direccion: "entrante" },
    ]);
    expect(
      await env.q("select 1 from conversacion where id = $1", [entrante.conversacionId]),
    ).toHaveLength(1);
    // nada de lo personal queda en ningún lado de ese cliente
    const volcado = JSON.stringify([
      await env.q("select * from cliente where id = $1", [entrante.clienteId]),
      await env.q("select * from mensaje where conversacion_id = $1", [entrante.conversacionId]),
      await env.q("select * from turno where id = $1", [turno.id]),
    ]);
    expect(volcado).not.toContain(telefono);
    expect(volcado).not.toContain("Cecilia");
    expect(volcado).not.toContain(waId);
    // el vecino no cambió
    expect(
      (await env.q("select telefono, nombre from cliente where id = $1", [vecino.clienteId]))[0],
    ).toMatchObject({ nombre: "Vecino" });
    expect(
      (
        await env.q("select contenido from mensaje where conversacion_id = $1", [
          vecino.conversacionId,
        ])
      )[0]?.contenido,
    ).toBe("hola vecino");
    // la reentrega del mismo mensaje de Meta tras el borrado no resucita nada
    const reentrega = await registrarMensajeEntrante(env.workerDb, {
      negocioId: t.negocioId,
      telefono,
      waMessageId: waId,
      tipo: "texto",
      contenido: "hola, soy Cecilia, mi DNI es 123",
      ahora: AHORA,
    });
    expect(reentrega).toMatchObject({ duplicado: true, debeResponderBot: false });
    expect(
      await env.q("select 1 from cliente where negocio_id = $1 and telefono = $2", [
        t.negocioId,
        telefono,
      ]),
    ).toHaveLength(0);
  });

  it("es idempotente y, tras borrar, el mismo número entra como un cliente nuevo", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const { cliente } = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono,
      nombre: "A",
      ahora: AHORA,
    });
    expect(
      await borrarCliente(env.appDb, ctxOwner(t), { clienteId: cliente.id, ahora: AHORA }),
    ).toMatchObject({ yaBorrado: false });
    expect(
      await borrarCliente(env.appDb, ctxOwner(t), {
        clienteId: cliente.id,
        ahora: new Date(AHORA.getTime() + 1000),
      }),
    ).toMatchObject({
      yaBorrado: true,
      turnosAnonimizados: 0,
      mensajesBorrados: 0,
    });
    expect(
      (await env.q("select borrado_at from cliente where id = $1", [cliente.id]))[0]?.borrado_at,
    ).toEqual(AHORA);
    const nuevo = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono,
      ahora: AHORA,
    });
    expect(nuevo.creado).toBe(true);
    expect(nuevo.cliente.id).not.toBe(cliente.id);
    expect(nuevo.cliente.nombre).toBeNull();
  });

  it("solo el owner borra: el staff recibe solo_owner, otro negocio cliente_no_encontrado, y no cambia nada", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const { servicioId } = await sembrar(t);
    const telefono = tel();
    const e = await registrarMensajeEntrante(env.workerDb, {
      negocioId: t.negocioId,
      telefono,
      nombre: "Cecilia",
      waMessageId: `wamid.${randomUUID()}`,
      tipo: "texto",
      contenido: "hola",
      ahora: AHORA,
    });
    await reservarTurno(env.appDb, ctxOwner(t), {
      servicioId,
      profesionalId: "cualquiera",
      inicio: INICIO,
      cliente: { nombre: "Cecilia", telefono },
      clienteId: e.clienteId,
      ahora: AHORA,
    });
    await expect(
      borrarCliente(env.appDb, ctxStaff(t), { clienteId: e.clienteId, ahora: AHORA }),
    ).rejects.toMatchObject({ codigo: "solo_owner" });
    await expect(
      borrarCliente(env.appDb, ctxOwner(otro), { clienteId: e.clienteId, ahora: AHORA }),
    ).rejects.toMatchObject({ codigo: "cliente_no_encontrado" });
    await expect(
      borrarCliente(env.appDb, ctxOwner(t), { clienteId: randomUUID(), ahora: AHORA }),
    ).rejects.toMatchObject({ codigo: "cliente_no_encontrado" });
    expect(
      (
        await env.q("select telefono, nombre, borrado_at from cliente where id = $1", [e.clienteId])
      )[0],
    ).toEqual({ telefono, nombre: "Cecilia", borrado_at: null });
    expect(
      (
        await env.q("select contenido from mensaje where conversacion_id = $1", [e.conversacionId])
      )[0]?.contenido,
    ).toBe("hola");
    expect(
      (await env.q("select cliente_nombre from turno where cliente_id = $1", [e.clienteId]))[0]
        ?.cliente_nombre,
    ).toBe("Cecilia");
  });

  it("la base no deja anonimizar un turno a mano si el cliente no está borrado, ni con marcas distintas", async () => {
    const t = await env.crearTenant();
    const { servicioId } = await sembrar(t);
    const telefono = tel();
    const { cliente } = await obtenerOCrearClienteDelNegocio(env.appDb, ctxOwner(t), {
      telefono,
      nombre: "C",
      ahora: AHORA,
    });
    const turno = await reservarTurno(env.appDb, ctxOwner(t), {
      servicioId,
      profesionalId: "cualquiera",
      inicio: INICIO,
      cliente: { nombre: "C", telefono },
      clienteId: cliente.id,
      ahora: AHORA,
    });
    const staff = env.asApp(t.negocioId, t.staff);
    expect(
      await constraintDe(
        staff("update turno set cliente_nombre = $2, cliente_telefono = $3 where id = $1", [
          turno.id,
          CLIENTE_ELIMINADO_NOMBRE,
          CLIENTE_ELIMINADO_TELEFONO,
        ]),
      ),
    ).toBe("turno_inmutable");
    await borrarCliente(env.appDb, ctxOwner(t), { clienteId: cliente.id, ahora: AHORA });
    // ya borrado: solo las marcas fijas
    expect(
      await constraintDe(
        env.q("update turno set cliente_nombre = 'Otro' where id = $1", [turno.id]),
      ),
    ).toBe("turno_inmutable");
    // y no se puede reservar a nombre de un cliente borrado
    expect(
      await constraintDe(
        env.q(
          `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, cliente_id,
                              inicio, fin, ocupado_hasta, precio)
           select negocio_id, profesional_id, servicio_id, 'x', 'y', cliente_id, inicio + interval '1 day',
                  fin + interval '1 day', ocupado_hasta + interval '1 day', precio from turno where id = $1`,
          [turno.id],
        ),
      ),
    ).toBe("turno_cliente_borrado");
  });

  it("borrar con turnos ya cancelados o sin turnos funciona y cuenta turnos futuros activos", async () => {
    const t = await env.crearTenant();
    const { servicioId } = await sembrar(t);
    const telefono = tel();
    const { cliente } = await obtenerOCrearClienteDelNegocio(env.appDb, ctxOwner(t), {
      telefono,
      nombre: "C",
      ahora: AHORA,
    });
    const turno = await reservarTurno(env.appDb, ctxOwner(t), {
      servicioId,
      profesionalId: "cualquiera",
      inicio: INICIO,
      cliente: { nombre: "C", telefono },
      clienteId: cliente.id,
      ahora: AHORA,
    });
    await env.q("update turno set estado = 'cancelado', cancelado_at = $2 where id = $1", [
      turno.id,
      AHORA,
    ]);
    const r = await borrarCliente(env.appDb, ctxOwner(t), { clienteId: cliente.id, ahora: AHORA });
    expect(r).toMatchObject({ turnosAnonimizados: 1, turnosFuturosActivos: 0 });
  });
});
