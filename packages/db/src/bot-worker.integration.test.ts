import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leerCatalogoBot, leerTurnoDelNegocio, listarTurnosDeCliente } from "./bot-motor.js";
import { asegurarUsuarioBot } from "./bot-usuario.js";
import {
  conversacionDeTurno,
  guardarTranscripcion,
  leerConversacionParaBot,
  leerMensajePersona,
  listarConversacionesPendientes,
  listarEntrantesPendientes,
  listarPersonasPendientes,
  listarSalientesPendientes,
  marcarMensajesAtendidos,
  registrarEstadoEntrega,
} from "./bot-worker.js";
import { borrarCliente } from "./clientes.js";
import {
  derivarConversacion,
  marcarEstadoEnvio,
  registrarMensajeEntrante,
  registrarMensajeSaliente,
  responderComoPersona,
  tomarConversacion,
} from "./conversaciones.js";
import { reservarConSena } from "./pagos.js";
import { crearEntorno, type Entorno, type Tenant } from "./test-harness.js";

// Fase 5 · T5: lecturas/escrituras del worker para atender conversaciones (idempotencia de envío, pendientes, motor del bot).

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
}, 60_000);
afterAll(async () => {
  await env.cerrar();
});

const AHORA = new Date("2031-03-01T12:00:00Z");
const mas = (ms: number) => new Date(AHORA.getTime() + ms);
const tel = () => `+54911${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

async function entrante(
  t: Tenant,
  extra: Partial<{
    telefono: string;
    contenido: string | null;
    tipo: "texto" | "audio";
    ahora: Date;
  }> = {},
) {
  return registrarMensajeEntrante(env.workerDb, {
    negocioId: t.negocioId,
    telefono: extra.telefono ?? tel(),
    nombre: "Cecilia",
    waMessageId: `wamid.${randomUUID()}`,
    tipo: extra.tipo ?? "texto",
    contenido: extra.contenido === undefined ? "hola" : extra.contenido,
    ahora: extra.ahora ?? AHORA,
  });
}

describe("registrarMensajeSaliente con claveEnvio y atendidos", () => {
  it("la misma clave no crea un segundo mensaje: pendiente se reanuda, enviado ya no se reenvía", async () => {
    const t = await env.crearTenant();
    const e = await entrante(t);
    const base = {
      conversacionId: e.conversacionId,
      tipo: "texto" as const,
      contenido: "¡Hola!",
      ahora: mas(1000),
      claveEnvio: `resp-${e.mensajeId}`,
    };
    const a = await registrarMensajeSaliente(env.workerDb, base);
    expect(a).toMatchObject({ enviar: true });
    const b = await registrarMensajeSaliente(env.workerDb, { ...base, contenido: "otro texto" });
    expect(b).toEqual({
      enviar: true,
      mensajeId: (a as { mensajeId: string }).mensajeId,
      reanudado: true,
    });
    await marcarEstadoEnvio(env.workerDb, {
      mensajeId: (a as { mensajeId: string }).mensajeId,
      estado: "enviado",
      waMessageId: "wamid.out1",
    });
    const c = await registrarMensajeSaliente(env.workerDb, base);
    expect(c).toEqual({
      enviar: false,
      motivo: "ya_enviado",
      mensajeId: (a as { mensajeId: string }).mensajeId,
    });
    const filas = await env.q("select contenido from mensaje where clave_envio = $1", [
      base.claveEnvio,
    ]);
    expect(filas).toEqual([{ contenido: "¡Hola!" }]);
  });

  it("diez intentos simultáneos con la misma clave dejan un solo mensaje", async () => {
    const t = await env.crearTenant();
    const e = await entrante(t);
    const rs = await Promise.all(
      Array.from({ length: 10 }, () =>
        registrarMensajeSaliente(env.workerDb, {
          conversacionId: e.conversacionId,
          tipo: "texto",
          contenido: "x",
          ahora: mas(1000),
          claveEnvio: "carrera",
        }),
      ),
    );
    expect(rs.every((r) => r.enviar)).toBe(true);
    expect(new Set(rs.map((r) => (r as { mensajeId: string }).mensajeId)).size).toBe(1);
    expect(await env.q("select 1 from mensaje where clave_envio = 'carrera'")).toHaveLength(1);
  });

  it("la misma clave en otra conversación del mismo negocio es datos_invalidos y no escribe", async () => {
    const t = await env.crearTenant();
    const a = await entrante(t);
    const b = await entrante(t);
    const base = { tipo: "texto" as const, contenido: "x", ahora: mas(1000), claveEnvio: "k1" };
    await registrarMensajeSaliente(env.workerDb, { ...base, conversacionId: a.conversacionId });
    await expect(
      registrarMensajeSaliente(env.workerDb, { ...base, conversacionId: b.conversacionId }),
    ).rejects.toMatchObject({ codigo: "datos_invalidos" });
  });

  it("marca los entrantes atendidos en la misma transacción y no marca los que están en humano", async () => {
    const t = await env.crearTenant();
    const tele = tel();
    const a = await entrante(t, { telefono: tele });
    const b = await entrante(t, { telefono: tele, ahora: mas(500) });
    expect(await listarEntrantesPendientes(env.workerDb, a.conversacionId)).toHaveLength(2);
    const r = await registrarMensajeSaliente(env.workerDb, {
      conversacionId: a.conversacionId,
      tipo: "texto",
      contenido: "ok",
      ahora: mas(1000),
      claveEnvio: "r1",
      atendidos: [a.mensajeId, b.mensajeId],
    });
    expect(r.enviar).toBe(true);
    expect(await listarEntrantesPendientes(env.workerDb, a.conversacionId)).toHaveLength(0);

    const c = await entrante(t, { telefono: tele, ahora: mas(2000) });
    await derivarConversacion(env.workerDb, {
      conversacionId: a.conversacionId,
      motivo: "pidio_persona",
      ahora: mas(2100),
    });
    const h = await registrarMensajeSaliente(env.workerDb, {
      conversacionId: a.conversacionId,
      tipo: "texto",
      contenido: "no",
      ahora: mas(2200),
      claveEnvio: "r2",
      atendidos: [c.mensajeId],
    });
    expect(h).toEqual({ enviar: false, motivo: "humano" });
    expect(await listarEntrantesPendientes(env.workerDb, a.conversacionId)).toHaveLength(1);
    expect(
      await marcarMensajesAtendidos(env.workerDb, {
        conversacionId: a.conversacionId,
        mensajeIds: [c.mensajeId],
        ahora: mas(2300),
      }),
    ).toBe(1);
  });
});

describe("guardarTranscripcion, estados de entrega y pendientes", () => {
  it("guarda la transcripción de un audio una sola vez y solo en audios de esa conversación", async () => {
    const t = await env.crearTenant();
    const a = await entrante(t, { tipo: "audio", contenido: null });
    const otra = await entrante(t);
    expect(
      await guardarTranscripcion(env.workerDb, {
        conversacionId: a.conversacionId,
        mensajeId: a.mensajeId,
        texto: "quiero un turno",
      }),
    ).toBe(true);
    expect(
      await guardarTranscripcion(env.workerDb, {
        conversacionId: a.conversacionId,
        mensajeId: a.mensajeId,
        texto: "otra cosa",
      }),
    ).toBe(false);
    expect(
      await guardarTranscripcion(env.workerDb, {
        conversacionId: otra.conversacionId,
        mensajeId: a.mensajeId,
        texto: "x",
      }),
    ).toBe(false);
    expect((await env.q("select contenido from mensaje where id = $1", [a.mensajeId]))[0]).toEqual({
      contenido: "quiero un turno",
    });
  });

  it("registrarEstadoEntrega solo avanza, no pisa cancelados y respeta el negocio", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const e = await entrante(t);
    const s = await registrarMensajeSaliente(env.workerDb, {
      conversacionId: e.conversacionId,
      tipo: "texto",
      contenido: "hola",
      ahora: mas(10),
    });
    if (!s.enviar) throw new Error("debía enviar");
    await marcarEstadoEnvio(env.workerDb, {
      mensajeId: s.mensajeId,
      estado: "enviado",
      waMessageId: "wamid.estado1",
    });
    const estado = async () =>
      (await env.q("select estado_envio from mensaje where id = $1", [s.mensajeId]))[0]
        ?.estado_envio;
    const dar = (negocioId: string, estado: "enviado" | "entregado" | "leido" | "fallido") =>
      registrarEstadoEntrega(env.workerDb, { negocioId, waMessageId: "wamid.estado1", estado });
    expect(await dar(otro.negocioId, "leido")).toBe(false);
    expect(await dar(t.negocioId, "leido")).toBe(true);
    expect(await estado()).toBe("leido");
    expect(await dar(t.negocioId, "entregado")).toBe(false);
    expect(await dar(t.negocioId, "fallido")).toBe(false);
    expect(await estado()).toBe("leido");
    expect(await dar(t.negocioId, "enviado")).toBe(false);
  });

  it("listarConversacionesPendientes ve entrantes sin atender (en bot) y respuestas sin enviar, dentro del rango", async () => {
    const t = await env.crearTenant();
    const ahora = new Date();
    const viejo = await entrante(t, { ahora: new Date(ahora.getTime() - 120_000) });
    await env.q("update mensaje set creado_at = $2 where id = $1", [
      viejo.mensajeId,
      new Date(ahora.getTime() - 120_000),
    ]);
    const reciente = await entrante(t, { ahora });
    const humano = await entrante(t, { ahora: new Date(ahora.getTime() - 120_000) });
    await env.q("update mensaje set creado_at = $2 where id = $1", [
      humano.mensajeId,
      new Date(ahora.getTime() - 120_000),
    ]);
    await derivarConversacion(env.workerDb, {
      conversacionId: humano.conversacionId,
      motivo: "x",
      ahora,
    });
    const lista = await listarConversacionesPendientes(env.workerDb, {
      ahora,
      minAntiguedadMs: 30_000,
      maxAntiguedadMs: 3_600_000,
      limite: 500,
    });
    const mias = lista.filter((l) => l.negocioId === t.negocioId).map((l) => l.conversacionId);
    expect(mias).toEqual([viejo.conversacionId]);
    expect(mias).not.toContain(reciente.conversacionId);
    expect(mias).not.toContain(humano.conversacionId);
    expect(await listarSalientesPendientes(env.workerDb, viejo.conversacionId)).toEqual([]);
  });

  it("conversacionDeTurno y leerConversacionParaBot devuelven lo de ese cliente y nada más", async () => {
    const t = await env.crearTenant();
    const e = await entrante(t, { telefono: "+5491155550001" });
    const c = await leerConversacionParaBot(env.workerDb, e.conversacionId);
    expect(c).toMatchObject({
      negocioId: t.negocioId,
      clienteId: e.clienteId,
      estado: "bot",
      telefono: "+5491155550001",
      nombre: "Cecilia",
      borrado: false,
    });
    expect(await leerConversacionParaBot(env.workerDb, randomUUID())).toBeNull();
    expect(
      await conversacionDeTurno(env.workerDb, { negocioId: t.negocioId, turnoId: randomUUID() }),
    ).toBeNull();
  });
});

describe("lecturas del motor para el bot (bajo el usuario Bot, con RLS)", () => {
  async function agenda(): Promise<Tenant & { corte: string; prof: string }> {
    const t = await env.crearTenant();
    const prof = randomUUID();
    const corte = randomUUID();
    await env.q(
      `insert into config_turnos (negocio_id, sena_tipo, sena_valor, sena_reembolsable_hasta_horas) values ($1, 'fija', 3000, 24)`,
      [t.negocioId],
    );
    await env.q(
      "insert into profesional (id, negocio_id, nombre, clave) values ($1, $2, 'Ana', 'ana')",
      [prof, t.negocioId],
    );
    await env.q(
      `insert into servicio (id, negocio_id, nombre, clave, duracion_min, precio, margen_min, sena_tipo) values ($1, $2, 'Corte', 'corte', 30, 7000, 0, 'heredar')`,
      [corte, t.negocioId],
    );
    await env.q(
      "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
      [t.negocioId, prof, corte],
    );
    for (const dia of [1, 2, 3, 4, 5]) {
      await env.q(
        "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '10:00', '20:00')",
        [t.negocioId, dia],
      );
    }
    return { ...t, corte, prof };
  }
  const local = (fecha: string, hora: string) => new Date(`${fecha}T${hora}:00-03:00`);
  const AHORA_T = local("2030-01-06", "12:00");

  it("lista solo los turnos futuros y activos del cliente pedido, no los de otro cliente ni los de otro negocio", async () => {
    const t = await agenda();
    const otro = await agenda();
    const usuarioId = await asegurarUsuarioBot(env.workerDb, t.negocioId);
    const ctx = { usuarioId, negocioId: t.negocioId };
    const a = await entrante(t, { telefono: "+5491155550002" });
    const b = await entrante(t, { telefono: "+5491155550003" });
    const r1 = await reservarConSena(env.appDb, ctx, {
      servicioId: t.corte,
      profesionalId: t.prof,
      inicio: local("2030-01-07", "10:00"),
      cliente: { nombre: "A", telefono: "+5491155550002" },
      clienteId: a.clienteId,
      ahora: AHORA_T,
    });
    const r2 = await reservarConSena(env.appDb, ctx, {
      servicioId: t.corte,
      profesionalId: t.prof,
      inicio: local("2030-01-07", "11:00"),
      cliente: { nombre: "B", telefono: "+5491155550003" },
      clienteId: b.clienteId,
      ahora: AHORA_T,
    });
    const delA = await listarTurnosDeCliente(env.appDb, ctx, {
      clienteId: a.clienteId,
      ahora: AHORA_T,
    });
    expect(delA.map((x) => x.id)).toEqual([r1.turno.id]);
    expect(delA[0]).toMatchObject({
      servicioNombre: "Corte",
      profesionalNombre: "Ana",
      estado: "pendiente_sena",
      senaMonto: 3000,
    });
    expect(
      await listarTurnosDeCliente(env.appDb, ctx, {
        clienteId: a.clienteId,
        ahora: local("2030-01-08", "00:00"),
      }),
    ).toEqual([]);
    // El mismo cliente consultado desde otro negocio: nada (RLS + filtro de negocio).
    const uOtro = await asegurarUsuarioBot(env.workerDb, otro.negocioId);
    expect(
      await listarTurnosDeCliente(
        env.appDb,
        { usuarioId: uOtro, negocioId: otro.negocioId },
        {
          clienteId: a.clienteId,
          ahora: AHORA_T,
        },
      ),
    ).toEqual([]);
    expect(
      await leerTurnoDelNegocio(
        env.appDb,
        { usuarioId: uOtro, negocioId: otro.negocioId },
        r2.turno.id,
      ),
    ).toBeNull();
    expect((await leerTurnoDelNegocio(env.appDb, ctx, r2.turno.id))?.clienteId).toBe(b.clienteId);

    const cat = await leerCatalogoBot(env.appDb, ctx);
    expect(cat.servicios).toEqual([{ id: t.corte, clave: "corte", nombre: "Corte", activo: true }]);
    expect(cat.profesionales).toEqual([{ id: t.prof, clave: "ana", nombre: "Ana", activo: true }]);

    const cd = await conversacionDeTurno(env.workerDb, {
      negocioId: t.negocioId,
      turnoId: r1.turno.id,
    });
    expect(cd).toEqual({ conversacionId: a.conversacionId, clienteId: a.clienteId });
    // Un negocio ajeno no ve ese turno.
    expect(
      await conversacionDeTurno(env.workerDb, { negocioId: otro.negocioId, turnoId: r1.turno.id }),
    ).toBeNull();
  });
});

describe("mensajes de personas pendientes de envío", () => {
  it("leerMensajePersona lee solo el de ese negocio y listarPersonasPendientes respeta el rango y el estado", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const e = await entrante(t, { ahora: new Date() });
    const ctx = { usuarioId: t.owner, negocioId: t.negocioId };
    await tomarConversacion(env.appDb, ctx, {
      conversacionId: e.conversacionId,
      ahora: new Date(),
    });
    const { mensajeId } = await responderComoPersona(env.appDb, ctx, {
      conversacionId: e.conversacionId,
      contenido: "  Hola, te escribe Ana  ",
      ahora: new Date(),
    });
    expect(
      await leerMensajePersona(env.workerDb, { negocioId: otro.negocioId, mensajeId }),
    ).toBeNull();
    expect(
      await leerMensajePersona(env.workerDb, { negocioId: t.negocioId, mensajeId }),
    ).toMatchObject({
      mensajeId,
      conversacionId: e.conversacionId,
      contenido: "Hola, te escribe Ana",
      estadoEnvio: "pendiente",
    });
    const rango = (min: number, max: number) =>
      listarPersonasPendientes(env.workerDb, {
        ahora: new Date(Date.now() + 60_000),
        minAntiguedadMs: min,
        maxAntiguedadMs: max,
        limite: 500,
      }).then((l) => l.filter((x) => x.negocioId === t.negocioId));
    expect(await rango(30_000, 3_600_000)).toEqual([{ negocioId: t.negocioId, mensajeId }]);
    expect(await rango(0, 1_000)).toEqual([]);
    await marcarEstadoEnvio(env.workerDb, {
      mensajeId,
      estado: "enviado",
      waMessageId: "wamid.p1",
    });
    expect(await rango(30_000, 3_600_000)).toEqual([]);
  });
});

describe("avisos del sistema (autor 'sistema'): salen aunque una persona tenga la conversación", () => {
  async function enHumano() {
    const t = await env.crearTenant();
    const e = await entrante(t, { ahora: new Date() });
    await derivarConversacion(env.workerDb, {
      conversacionId: e.conversacionId,
      motivo: "pidio_persona",
      ahora: new Date(),
    });
    return { t, e };
  }

  it("con la conversación en humano: el chat del bot sigue bloqueado y el aviso del sistema se registra", async () => {
    const { e } = await enHumano();
    const claveConfirmacion = `confirmacion-${randomUUID()}`;
    const base = { conversacionId: e.conversacionId, tipo: "texto" as const, ahora: new Date() };
    expect(
      await registrarMensajeSaliente(env.workerDb, {
        ...base,
        contenido: "chat",
        claveEnvio: "c1",
      }),
    ).toEqual({ enviar: false, motivo: "humano" });
    const r = await registrarMensajeSaliente(env.workerDb, {
      ...base,
      contenido: "✅ Listo",
      claveEnvio: claveConfirmacion,
      autor: "sistema",
    });
    expect(r.enviar).toBe(true);
    const [m] = await env.q(
      "select autor, tipo, estado_envio from mensaje where clave_envio = $1",
      [claveConfirmacion],
    );
    expect(m).toEqual({ autor: "sistema", tipo: "texto", estado_envio: "pendiente" });
    // Idempotente por clave, como el del bot.
    expect(
      await registrarMensajeSaliente(env.workerDb, {
        ...base,
        contenido: "x",
        claveEnvio: claveConfirmacion,
        autor: "sistema",
      }),
    ).toMatchObject({ enviar: true, reanudado: true });
  });

  it("mantiene la ventana de 24 h (texto fuera de ella no; plantilla sí) y no escribe a un cliente borrado", async () => {
    const t = await env.crearTenant();
    const e = await entrante(t, { ahora: new Date(Date.now() - 25 * 3_600_000) });
    const base = {
      conversacionId: e.conversacionId,
      contenido: "aviso",
      ahora: new Date(),
      autor: "sistema" as const,
    };
    expect(
      await registrarMensajeSaliente(env.workerDb, {
        ...base,
        tipo: "link_sena",
        claveEnvio: `link-${randomUUID()}`,
      }),
    ).toEqual({
      enviar: false,
      motivo: "fuera_de_ventana",
    });
    expect(
      (
        await registrarMensajeSaliente(env.workerDb, {
          ...base,
          tipo: "plantilla",
          claveEnvio: `confirmacion-${randomUUID()}`,
        })
      ).enviar,
    ).toBe(true);
    const ctx = { usuarioId: t.owner, negocioId: t.negocioId };
    await borrarCliente(env.appDb, ctx, { clienteId: e.clienteId, ahora: new Date() });
    expect(
      await registrarMensajeSaliente(env.workerDb, {
        ...base,
        tipo: "plantilla",
        claveEnvio: `link-${randomUUID()}`,
      }),
    ).toEqual({
      enviar: false,
      motivo: "cliente_borrado",
    });
  });

  it("la base (trigger y RLS) lo hace cumplir: el worker no puede insertar chat de 'bot' en humano ni el panel escribir como 'sistema'", async () => {
    const { t, e } = await enHumano();
    const insertar = (autor: string, clave: string | null = null, tipo = "texto") =>
      env.asWorker(
        `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, estado_envio, clave_envio)
         values ($1, $2, 'saliente', $3, $4, 'x', 'pendiente', $5)`,
        [e.conversacionId, t.negocioId, autor, tipo, clave],
      );
    await expect(insertar("bot")).rejects.toMatchObject({ constraint: "mensaje_bot_pausado" });
    await expect(insertar("sistema", `link-${randomUUID()}`)).resolves.toBeDefined();
    await expect(insertar("persona")).rejects.toBeDefined();
    const comoPanel = env.asApp(t.negocioId, t.owner);
    await expect(
      comoPanel(
        `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, estado_envio, clave_envio)
         values ($1, $2, 'saliente', 'sistema', 'texto', 'x', 'pendiente', $3)`,
        [e.conversacionId, t.negocioId, `link-${randomUUID()}`],
      ),
    ).rejects.toBeDefined();
    await expect(
      env.q("update mensaje set autor = 'bot' where conversacion_id = $1 and autor = 'sistema'", [
        e.conversacionId,
      ]),
    ).rejects.toMatchObject({ constraint: "mensaje_inmutable" });
  });

  it("`sistema` solo con clave link-<uuid> o confirmacion-<uuid>: con texto arbitrario en una conversación en humano la base lo rechaza", async () => {
    const { t, e } = await enHumano();
    const insertar = (clave: string | null, tipo = "texto") =>
      env.asWorker(
        `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, estado_envio, clave_envio)
         values ($1, $2, 'saliente', 'sistema', $3, 'cualquier texto', 'pendiente', $4)`,
        [e.conversacionId, t.negocioId, tipo, clave],
      );
    const u = randomUUID();
    for (const mala of [
      "k2",
      null,
      `resp-${u}`,
      `aviso-${u}`,
      "link-k2",
      `link-${u}x`,
      `xlink-${u}`,
      `LINK-${u}`,
      `confirmacion-${u.slice(1)}`,
    ]) {
      await expect(insertar(mala), String(mala)).rejects.toMatchObject({
        constraint: "mensaje_sistema_clave",
      });
    }
    // Por el repositorio (el camino real) también.
    await expect(
      registrarMensajeSaliente(env.workerDb, {
        conversacionId: e.conversacionId,
        tipo: "texto",
        contenido: "mensaje libre",
        ahora: new Date(),
        claveEnvio: "k2",
        autor: "sistema",
      }),
    ).rejects.toBeDefined();
    expect(
      await env.q("select 1 from mensaje where conversacion_id = $1 and autor = 'sistema'", [
        e.conversacionId,
      ]),
    ).toHaveLength(0);
    for (const buena of [`link-${randomUUID()}`, `confirmacion-${randomUUID()}`]) {
      await expect(insertar(buena)).resolves.toBeDefined();
    }
    await expect(insertar(`link-${randomUUID()}`, "plantilla")).resolves.toBeDefined();
    await expect(insertar(`link-${randomUUID()}`, "link_sena")).resolves.toBeDefined();
  });
});
