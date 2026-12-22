import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { borrarCliente } from "./clientes.js";
import {
  derivarConversacion,
  devolverAlBot,
  listarConversaciones,
  listarMensajesRecientes,
  marcarEstadoEnvio,
  obtenerConversacion,
  registrarMensajeEntrante,
  registrarMensajeSaliente,
  responderComoPersona,
  tomarConversacion,
  VENTANA_MENSAJES_MS,
} from "./conversaciones.js";
import { constraintDe, crearEntorno, type Entorno, sqlstate, type Tenant } from "./test-harness.js";

// Fase 5 · T2 (S4, S6): conversaciones y mensajes por negocio, estado bot/humano, idempotencia y carreras.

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
const ctxOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const ctxStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });

async function entrante(
  t: Tenant,
  extra: Partial<{
    telefono: string;
    contenido: string | null;
    tipo: "texto" | "audio";
    ahora: Date;
    waMessageId: string;
  }> = {},
) {
  return registrarMensajeEntrante(env.workerDb, {
    negocioId: t.negocioId,
    telefono: extra.telefono ?? tel(),
    nombre: "Cecilia",
    waMessageId: extra.waMessageId ?? `wamid.${randomUUID()}`,
    tipo: extra.tipo ?? "texto",
    contenido: extra.contenido === undefined ? "hola" : extra.contenido,
    ahora: extra.ahora ?? AHORA,
  });
}

describe("registrarMensajeEntrante (worker): idempotente y consciente del estado (S4)", () => {
  it("un número nuevo crea cliente, conversación en 'bot' y el mensaje; el bot debe responder", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const r = await entrante(t, { telefono, contenido: "hola! tenés turno?" });
    expect(r).toMatchObject({ duplicado: false, debeResponderBot: true, clienteNuevo: true });
    const [c] = await env.q(
      "select telefono, nombre, ultimo_contacto_at from cliente where id = $1",
      [r.clienteId],
    );
    expect(c).toMatchObject({ telefono, nombre: "Cecilia", ultimo_contacto_at: AHORA });
    const [v] = await env.q(
      "select estado, ultimo_mensaje_cliente_at, derivada_at, tomada_por from conversacion where id = $1",
      [r.conversacionId],
    );
    expect(v).toEqual({
      estado: "bot",
      ultimo_mensaje_cliente_at: AHORA,
      derivada_at: null,
      tomada_por: null,
    });
    const [m] = await env.q(
      "select direccion, autor, tipo, contenido, estado_envio, creado_at from mensaje where id = $1",
      [r.mensajeId],
    );
    expect(m).toEqual({
      direccion: "entrante",
      autor: "cliente",
      tipo: "texto",
      contenido: "hola! tenés turno?",
      estado_envio: null,
      creado_at: AHORA,
    });
  });

  it("el segundo mensaje reutiliza cliente y conversación y mueve la ventana de 24 h", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const a = await entrante(t, { telefono });
    const b = await entrante(t, { telefono, ahora: mas(3_600_000) });
    expect(b.clienteId).toBe(a.clienteId);
    expect(b.conversacionId).toBe(a.conversacionId);
    expect(b.clienteNuevo).toBe(false);
    expect(
      (
        await env.q("select ultimo_mensaje_cliente_at from conversacion where id = $1", [
          a.conversacionId,
        ])
      )[0]?.ultimo_mensaje_cliente_at,
    ).toEqual(mas(3_600_000));
  });

  it("el mismo wa_message_id dos veces deja UNA fila, no mueve la ventana hacia atrás y no pide responder otra vez", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const waMessageId = `wamid.${randomUUID()}`;
    const a = await entrante(t, { telefono, waMessageId, ahora: mas(5000) });
    const b = await entrante(t, { telefono, waMessageId, ahora: AHORA });
    expect(b).toMatchObject({
      duplicado: true,
      debeResponderBot: false,
      mensajeId: a.mensajeId,
      conversacionId: a.conversacionId,
    });
    expect(
      await env.q("select 1 from mensaje where conversacion_id = $1", [a.conversacionId]),
    ).toHaveLength(1);
    expect(
      (
        await env.q("select ultimo_mensaje_cliente_at from conversacion where id = $1", [
          a.conversacionId,
        ])
      )[0]?.ultimo_mensaje_cliente_at,
    ).toEqual(mas(5000));
  });

  it("el mismo wa_message_id en dos negocios distintos son mensajes distintos", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const waMessageId = `wamid.${randomUUID()}`;
    expect((await entrante(a, { waMessageId })).duplicado).toBe(false);
    expect((await entrante(b, { waMessageId })).duplicado).toBe(false);
  });

  it("dos mensajes simultáneos de un número nuevo dejan UN cliente, UNA conversación y los dos mensajes", async () => {
    for (let i = 0; i < 5; i++) {
      const t = await env.crearTenant();
      const telefono = tel();
      const rs = await Promise.all([
        entrante(t, { telefono, contenido: "uno" }),
        entrante(t, { telefono, contenido: "dos" }),
      ]);
      expect(rs[0].clienteId).toBe(rs[1].clienteId);
      expect(rs[0].conversacionId).toBe(rs[1].conversacionId);
      expect(rs.filter((r) => r.clienteNuevo)).toHaveLength(1);
      expect(
        await env.q("select 1 from cliente where negocio_id = $1", [t.negocioId]),
      ).toHaveLength(1);
      expect(
        await env.q("select 1 from conversacion where negocio_id = $1", [t.negocioId]),
      ).toHaveLength(1);
      expect(
        await env.q("select 1 from mensaje where negocio_id = $1", [t.negocioId]),
      ).toHaveLength(2);
    }
  });

  it("la misma entrega simultánea 8 veces deja un solo mensaje y exactamente una respuesta del bot", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const waMessageId = `wamid.${randomUUID()}`;
    const rs = await Promise.all(
      Array.from({ length: 8 }, () => entrante(t, { telefono, waMessageId })),
    );
    expect(rs.filter((r) => !r.duplicado)).toHaveLength(1);
    expect(rs.filter((r) => r.debeResponderBot)).toHaveLength(1);
    expect(await env.q("select 1 from mensaje where negocio_id = $1", [t.negocioId])).toHaveLength(
      1,
    );
    expect(await env.q("select 1 from cliente where negocio_id = $1", [t.negocioId])).toHaveLength(
      1,
    );
  });

  it("con la conversación en 'humano' el mensaje se guarda pero el bot NO debe responder", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const a = await entrante(t, { telefono });
    await tomarConversacion(env.appDb, ctxOwner(t), {
      conversacionId: a.conversacionId,
      ahora: AHORA,
    });
    const b = await entrante(t, { telefono, contenido: "¿hay alguien?", ahora: mas(1000) });
    expect(b).toMatchObject({ duplicado: false, debeResponderBot: false });
    expect(
      await env.q("select 1 from mensaje where conversacion_id = $1", [a.conversacionId]),
    ).toHaveLength(2);
  });

  it("valida la entrada y no guarda nada si es inválida; un audio puede llegar sin texto", async () => {
    const t = await env.crearTenant();
    const base = {
      negocioId: t.negocioId,
      telefono: tel(),
      waMessageId: "wamid.x",
      tipo: "texto" as const,
      contenido: "hola",
      ahora: AHORA,
    };
    const malos = [
      { ...base, telefono: "11 5555" },
      { ...base, waMessageId: "" },
      { ...base, waMessageId: "w".repeat(257) },
      { ...base, contenido: "" },
      { ...base, contenido: "a".repeat(4097) },
      { ...base, contenido: "ho\u0000la" },
      { ...base, contenido: null },
      { ...base, tipo: "plantilla" as never },
      { ...base, ahora: new Date("x") },
    ];
    for (const m of malos) {
      await expect(registrarMensajeEntrante(env.workerDb, m)).rejects.toMatchObject({
        codigo: "datos_invalidos",
      });
    }
    expect(await env.q("select 1 from cliente where negocio_id = $1", [t.negocioId])).toHaveLength(
      0,
    );
    const audio = await registrarMensajeEntrante(env.workerDb, {
      ...base,
      tipo: "audio",
      contenido: null,
      waMessageId: "wamid.audio",
    });
    expect(audio.duplicado).toBe(false);
    expect(
      (await env.q("select tipo, contenido from mensaje where id = $1", [audio.mensajeId]))[0],
    ).toEqual({ tipo: "audio", contenido: null });
  });
});

describe("derivar / tomar / devolver: transiciones con errores claros (S6)", () => {
  it("derivarConversacion pasa a 'humano' con motivo; repetirlo es idempotente y no pisa el motivo", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const a = await derivarConversacion(env.workerDb, {
      conversacionId,
      motivo: "cliente_pide_persona",
      ahora: mas(1000),
    });
    expect(a).toMatchObject({ estado: "humano", cambio: true });
    const b = await derivarConversacion(env.workerDb, {
      conversacionId,
      motivo: "otro_motivo",
      ahora: mas(2000),
    });
    expect(b).toMatchObject({ estado: "humano", cambio: false });
    expect(
      (
        await env.q(
          "select estado, derivada_at, derivada_motivo, tomada_por from conversacion where id = $1",
          [conversacionId],
        )
      )[0],
    ).toEqual({
      estado: "humano",
      derivada_at: mas(1000),
      derivada_motivo: "cliente_pide_persona",
      tomada_por: null,
    });
    await expect(
      derivarConversacion(env.workerDb, {
        conversacionId: randomUUID(),
        motivo: "x",
        ahora: AHORA,
      }),
    ).rejects.toMatchObject({ codigo: "conversacion_no_encontrada" });
  });

  it("el motivo es un código corto (nunca texto libre del cliente)", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    for (const motivo of [
      "",
      "Quiero hablar con alguien",
      "a".repeat(101),
      "con espacios",
      "MAYUS",
    ]) {
      await expect(
        derivarConversacion(env.workerDb, { conversacionId, motivo, ahora: AHORA }),
      ).rejects.toMatchObject({ codigo: "datos_invalidos" });
    }
    expect(
      (await env.q("select estado from conversacion where id = $1", [conversacionId]))[0]?.estado,
    ).toBe("bot");
  });

  it("tomarConversacion: desde 'bot' o derivada; otro miembro recibe ya_tomada; el mismo es idempotente", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const a = await tomarConversacion(env.appDb, ctxStaff(t), { conversacionId, ahora: mas(1000) });
    expect(a).toMatchObject({ estado: "humano", tomadaPor: t.staff });
    expect(
      (await env.q("select derivada_motivo from conversacion where id = $1", [conversacionId]))[0]
        ?.derivada_motivo,
    ).toBe("tomada_manual");
    await expect(
      tomarConversacion(env.appDb, ctxOwner(t), { conversacionId, ahora: mas(2000) }),
    ).rejects.toMatchObject({ codigo: "ya_tomada" });
    const otra = await tomarConversacion(env.appDb, ctxStaff(t), {
      conversacionId,
      ahora: mas(3000),
    });
    expect(otra.tomadaPor).toBe(t.staff);

    // derivada por el bot y sin dueño: el primero que la toma se la queda y conserva el motivo
    const c2 = await entrante(t);
    await derivarConversacion(env.workerDb, {
      conversacionId: c2.conversacionId,
      motivo: "consulta_compleja",
      ahora: AHORA,
    });
    const b = await tomarConversacion(env.appDb, ctxOwner(t), {
      conversacionId: c2.conversacionId,
      ahora: mas(1000),
    });
    expect(b).toMatchObject({ estado: "humano", tomadaPor: t.owner });
    expect(
      (
        await env.q("select derivada_motivo from conversacion where id = $1", [c2.conversacionId])
      )[0]?.derivada_motivo,
    ).toBe("consulta_compleja");
  });

  it("devolverAlBot: humano -> bot limpia derivación y dueño; si ya está en bot es ya_en_bot", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    await expect(devolverAlBot(env.appDb, ctxOwner(t), { conversacionId })).rejects.toMatchObject({
      codigo: "ya_en_bot",
    });
    await tomarConversacion(env.appDb, ctxStaff(t), { conversacionId, ahora: AHORA });
    const r = await devolverAlBot(env.appDb, ctxOwner(t), { conversacionId });
    expect(r).toMatchObject({ estado: "bot", tomadaPor: null });
    expect(
      (
        await env.q(
          "select estado, derivada_at, derivada_motivo, tomada_por from conversacion where id = $1",
          [conversacionId],
        )
      )[0],
    ).toEqual({
      estado: "bot",
      derivada_at: null,
      derivada_motivo: null,
      tomada_por: null,
    });
    await expect(devolverAlBot(env.appDb, ctxOwner(t), { conversacionId })).rejects.toMatchObject({
      codigo: "ya_en_bot",
    });
  });

  it("otro negocio (o un no miembro) no ve ni toca la conversación", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const { conversacionId } = await entrante(a);
    await expect(
      tomarConversacion(env.appDb, ctxOwner(b), { conversacionId, ahora: AHORA }),
    ).rejects.toMatchObject({ codigo: "conversacion_no_encontrada" });
    await expect(devolverAlBot(env.appDb, ctxOwner(b), { conversacionId })).rejects.toMatchObject({
      codigo: "conversacion_no_encontrada",
    });
    await expect(
      tomarConversacion(
        env.appDb,
        { usuarioId: b.owner, negocioId: a.negocioId },
        { conversacionId, ahora: AHORA },
      ),
    ).rejects.toMatchObject({ codigo: "conversacion_no_encontrada" });
    expect(
      (await env.q("select estado from conversacion where id = $1", [conversacionId]))[0]?.estado,
    ).toBe("bot");
  });

  it("la base: el worker (el bot) no puede devolverse el control ni asignar dueño; tomada_por solo uno mismo", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    await derivarConversacion(env.workerDb, { conversacionId, motivo: "x", ahora: AHORA });
    expect(
      await constraintDe(
        env.asWorker(
          "update conversacion set estado = 'bot', derivada_at = null, derivada_motivo = null where id = $1",
          [conversacionId],
        ),
      ),
    ).toBe("conversacion_devolver_solo_persona");
    expect(
      await sqlstate(
        env.asWorker("update conversacion set tomada_por = $2 where id = $1", [
          conversacionId,
          t.owner,
        ]),
      ),
    ).toBe("42501");
    const staff = env.asApp(t.negocioId, t.staff);
    expect(
      await sqlstate(
        staff("update conversacion set estado = 'humano', tomada_por = $2 where id = $1", [
          conversacionId,
          t.owner,
        ]),
      ),
    ).toBe("42501");
    expect(
      await sqlstate(
        staff("update conversacion set ultimo_mensaje_cliente_at = now() where id = $1", [
          conversacionId,
        ]),
      ),
    ).toBe("42501");
    expect(await sqlstate(staff("delete from conversacion where id = $1", [conversacionId]))).toBe(
      "42501",
    );
    expect(
      await sqlstate(
        staff(
          "insert into conversacion (negocio_id, cliente_id) select negocio_id, cliente_id from conversacion where id = $1",
          [conversacionId],
        ),
      ),
    ).toBe("42501");
  });

  it("CHECKs: estado y campos de derivación consistentes; inmutables id/negocio/cliente; la ventana no retrocede", async () => {
    const t = await env.crearTenant();
    const { conversacionId, clienteId } = await entrante(t);
    expect(
      await sqlstate(
        env.q("update conversacion set estado = 'humano' where id = $1", [conversacionId]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        env.q("update conversacion set estado = 'zombi' where id = $1", [conversacionId]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        env.q("update conversacion set tomada_por = $2 where id = $1", [conversacionId, t.owner]),
      ),
    ).toBe("23514");
    expect(
      await constraintDe(
        env.q("update conversacion set cliente_id = $2 where id = $1", [
          conversacionId,
          randomUUID(),
        ]),
      ),
    ).toBeDefined();
    expect(
      await constraintDe(
        env.q("update conversacion set ultimo_mensaje_cliente_at = $2 where id = $1", [
          conversacionId,
          new Date(0),
        ]),
      ),
    ).toBe("conversacion_ventana");
    expect(
      await sqlstate(
        env.q("insert into conversacion (negocio_id, cliente_id) values ($1, $2)", [
          t.negocioId,
          clienteId,
        ]),
      ),
    ).toBe("23505");
    const otro = await env.crearTenant();
    expect(
      await sqlstate(
        env.q("insert into conversacion (negocio_id, cliente_id) values ($1, $2)", [
          otro.negocioId,
          clienteId,
        ]),
      ),
    ).toBe("23503");
  });
});

describe("mensajes salientes: ventana de 24 h y el guard bot ↔ humano", () => {
  it("el bot responde en 'bot' dentro de la ventana; el mensaje queda 'pendiente' de envío", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const r = await registrarMensajeSaliente(env.workerDb, {
      conversacionId,
      tipo: "texto",
      contenido: "¡Hola!",
      ahora: mas(60_000),
    });
    expect(r).toMatchObject({ enviar: true });
    if (!r.enviar) throw new Error("debía enviar");
    expect(
      (
        await env.q(
          "select direccion, autor, tipo, contenido, estado_envio, wa_message_id, usuario_id from mensaje where id = $1",
          [r.mensajeId],
        )
      )[0],
    ).toEqual({
      direccion: "saliente",
      autor: "bot",
      tipo: "texto",
      contenido: "¡Hola!",
      estado_envio: "pendiente",
      wa_message_id: null,
      usuario_id: null,
    });
  });

  it("fuera de la ventana de 24 h solo pasan plantillas; justo a las 24 h ya está cerrada", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    expect(VENTANA_MENSAJES_MS).toBe(24 * 3_600_000);
    const dentro = await registrarMensajeSaliente(env.workerDb, {
      conversacionId,
      tipo: "texto",
      contenido: "ok",
      ahora: mas(VENTANA_MENSAJES_MS - 1),
    });
    expect(dentro.enviar).toBe(true);
    for (const tipo of ["texto", "link_sena"] as const) {
      const fuera = await registrarMensajeSaliente(env.workerDb, {
        conversacionId,
        tipo,
        contenido: "tarde",
        ahora: mas(VENTANA_MENSAJES_MS),
      });
      expect(fuera).toEqual({ enviar: false, motivo: "fuera_de_ventana" });
    }
    const plantilla = await registrarMensajeSaliente(env.workerDb, {
      conversacionId,
      tipo: "plantilla",
      contenido: "recordatorio_turno",
      ahora: mas(VENTANA_MENSAJES_MS * 3),
    });
    expect(plantilla.enviar).toBe(true);
    expect(
      await env.q("select 1 from mensaje where conversacion_id = $1 and direccion = 'saliente'", [
        conversacionId,
      ]),
    ).toHaveLength(2);
  });

  it("con la conversación en 'humano' el bot NO envía y no queda ninguna fila", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    await tomarConversacion(env.appDb, ctxOwner(t), { conversacionId, ahora: AHORA });
    const r = await registrarMensajeSaliente(env.workerDb, {
      conversacionId,
      tipo: "texto",
      contenido: "hola",
      ahora: mas(1000),
    });
    expect(r).toEqual({ enviar: false, motivo: "humano" });
    expect(
      await env.q("select 1 from mensaje where conversacion_id = $1 and direccion = 'saliente'", [
        conversacionId,
      ]),
    ).toHaveLength(0);
    await expect(
      registrarMensajeSaliente(env.workerDb, {
        conversacionId: randomUUID(),
        tipo: "texto",
        contenido: "x",
        ahora: AHORA,
      }),
    ).rejects.toMatchObject({ codigo: "conversacion_no_encontrada" });
    await expect(
      registrarMensajeSaliente(env.workerDb, {
        conversacionId,
        tipo: "texto",
        contenido: "",
        ahora: AHORA,
      }),
    ).rejects.toMatchObject({ codigo: "datos_invalidos" });
    await expect(
      registrarMensajeSaliente(env.workerDb, {
        conversacionId,
        tipo: "audio" as never,
        contenido: "x",
        ahora: AHORA,
      }),
    ).rejects.toMatchObject({ codigo: "datos_invalidos" });
  });

  it("responderComoPersona: solo en 'humano', con el usuario autor; el staff también; otro negocio no", async () => {
    const t = await env.crearTenant();
    const b = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    await expect(
      responderComoPersona(env.appDb, ctxOwner(t), {
        conversacionId,
        contenido: "hola",
        ahora: mas(1000),
      }),
    ).rejects.toMatchObject({ codigo: "no_esta_en_humano" });
    await tomarConversacion(env.appDb, ctxStaff(t), { conversacionId, ahora: AHORA });
    const r = await responderComoPersona(env.appDb, ctxStaff(t), {
      conversacionId,
      contenido: "Hola, te escribo yo",
      ahora: mas(1000),
    });
    expect(
      (
        await env.q(
          "select direccion, autor, tipo, usuario_id, estado_envio, contenido from mensaje where id = $1",
          [r.mensajeId],
        )
      )[0],
    ).toEqual({
      direccion: "saliente",
      autor: "persona",
      tipo: "texto",
      usuario_id: t.staff,
      estado_envio: "pendiente",
      contenido: "Hola, te escribo yo",
    });
    await expect(
      responderComoPersona(env.appDb, ctxOwner(b), {
        conversacionId,
        contenido: "hack",
        ahora: mas(1000),
      }),
    ).rejects.toMatchObject({ codigo: "conversacion_no_encontrada" });
    await expect(
      responderComoPersona(env.appDb, ctxOwner(t), {
        conversacionId,
        contenido: "tarde",
        ahora: mas(VENTANA_MENSAJES_MS),
      }),
    ).rejects.toMatchObject({ codigo: "fuera_de_ventana" });
    await expect(
      responderComoPersona(env.appDb, ctxOwner(t), {
        conversacionId,
        contenido: "  ",
        ahora: mas(1000),
      }),
    ).rejects.toMatchObject({ codigo: "datos_invalidos" });
    await devolverAlBot(env.appDb, ctxOwner(t), { conversacionId });
    await expect(
      responderComoPersona(env.appDb, ctxOwner(t), {
        conversacionId,
        contenido: "otra",
        ahora: mas(2000),
      }),
    ).rejects.toMatchObject({ codigo: "no_esta_en_humano" });
    expect(
      await env.q("select 1 from mensaje where conversacion_id = $1 and autor = 'persona'", [
        conversacionId,
      ]),
    ).toHaveLength(1);
  });

  it("la base impone el guard aun con SQL directo: bot solo en 'bot', persona solo en 'humano', y las políticas por rol", async () => {
    const t = await env.crearTenant();
    const b = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const insertBot = (autor: string) =>
      `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, estado_envio, creado_at)
       values ($1, $2, 'saliente', '${autor}', 'texto', 'x', 'pendiente', '${AHORA.toISOString()}')`;
    const insertPersona = (usuario: string) =>
      `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, usuario_id, estado_envio, creado_at)
       values ($1, $2, 'saliente', 'persona', 'texto', 'x', '${usuario}', 'pendiente', '${AHORA.toISOString()}')`;
    const staff = env.asApp(t.negocioId, t.staff);

    // conversación en 'bot': la persona no puede escribir (guard), la app no escribe como bot ni como cliente
    expect(await constraintDe(staff(insertPersona(t.staff), [conversacionId, t.negocioId]))).toBe(
      "mensaje_persona_requiere_humano",
    );
    expect(await sqlstate(staff(insertBot("bot"), [conversacionId, t.negocioId]))).toBe("42501");
    expect(
      await sqlstate(
        staff(
          `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, wa_message_id)
           values ($1, $2, 'entrante', 'cliente', 'texto', 'x', 'wamid.f')`,
          [conversacionId, t.negocioId],
        ),
      ),
    ).toBe("42501");
    // el bot sí escribe en 'bot'
    await env.asWorker(insertBot("bot"), [conversacionId, t.negocioId]);
    await derivarConversacion(env.workerDb, { conversacionId, motivo: "x", ahora: AHORA });
    // en 'humano': el bot no puede escribir (guard) ni la persona por el worker; la persona sí, pero solo como sí misma
    expect(await constraintDe(env.asWorker(insertBot("bot"), [conversacionId, t.negocioId]))).toBe(
      "mensaje_bot_pausado",
    );
    expect(
      await sqlstate(env.asWorker(insertPersona(t.staff), [conversacionId, t.negocioId])),
    ).toBe("42501");
    await staff(insertPersona(t.staff), [conversacionId, t.negocioId]);
    expect(await sqlstate(staff(insertPersona(t.owner), [conversacionId, t.negocioId]))).toBe(
      "42501",
    );
    expect(await sqlstate(staff(insertPersona(randomUUID()), [conversacionId, t.negocioId]))).toBe(
      "42501",
    );
    // otro negocio: ni con su negocio activo ni apuntando al ajeno
    const otroStaff = env.asApp(b.negocioId, b.staff);
    expect(await sqlstate(otroStaff(insertPersona(b.staff), [conversacionId, t.negocioId]))).toBe(
      "42501",
    );
    expect(await sqlstate(otroStaff(insertPersona(b.staff), [conversacionId, b.negocioId]))).toBe(
      "42501",
    );
    // coherencia de la fila: el negocio del mensaje debe ser el de la conversación (FK compuesta, aun como admin)
    expect(await sqlstate(env.q(insertBot("bot"), [conversacionId, b.negocioId]))).toBe("23503");
  });

  it("CHECKs de mensaje: tamaño, entrante con wa id, tipos por dirección, autor por dirección", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const ins = (cols: string, vals: string) =>
      env.q(`insert into mensaje (conversacion_id, negocio_id, ${cols}) values ($1, $2, ${vals})`, [
        conversacionId,
        t.negocioId,
      ]);
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, wa_message_id",
          `'entrante','cliente','texto','${"a".repeat(4097)}','w1'`,
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(ins("direccion, autor, tipo, contenido", "'entrante','cliente','texto','x'")),
    ).toBe("23514");
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, wa_message_id",
          "'entrante','bot','texto','x','w2'",
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, wa_message_id",
          "'entrante','cliente','plantilla','x','w3'",
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, estado_envio",
          "'saliente','bot','audio','x','pendiente'",
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, estado_envio",
          "'saliente','cliente','texto','x','pendiente'",
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(ins("direccion, autor, tipo, contenido", "'saliente','bot','texto','x'")),
    ).toBe("23514");
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, estado_envio",
          "'saliente','bot','texto','x','enviado'",
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, estado_envio",
          "'saliente','bot','texto','','pendiente'",
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, wa_message_id",
          "'entrante','cliente','texto','x','wamid.dup'",
        ),
      ),
    ).toBeUndefined();
    expect(
      await sqlstate(
        ins(
          "direccion, autor, tipo, contenido, wa_message_id",
          "'entrante','cliente','texto','x','wamid.dup'",
        ),
      ),
    ).toBe("23505");
  });

  it("marcarEstadoEnvio (worker): registra el id de WhatsApp una vez y avanza el estado; 'cancelado' es final", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const r = await registrarMensajeSaliente(env.workerDb, {
      conversacionId,
      tipo: "texto",
      contenido: "hola",
      ahora: mas(1000),
    });
    if (!r.enviar) throw new Error("debía enviar");
    await marcarEstadoEnvio(env.workerDb, {
      mensajeId: r.mensajeId,
      estado: "enviado",
      waMessageId: "wamid.out1",
    });
    await marcarEstadoEnvio(env.workerDb, { mensajeId: r.mensajeId, estado: "entregado" });
    expect(
      (
        await env.q("select estado_envio, wa_message_id from mensaje where id = $1", [r.mensajeId])
      )[0],
    ).toEqual({ estado_envio: "entregado", wa_message_id: "wamid.out1" });
    await expect(
      marcarEstadoEnvio(env.workerDb, {
        mensajeId: r.mensajeId,
        estado: "leido",
        waMessageId: "wamid.otro",
      }),
    ).rejects.toMatchObject({ codigo: "datos_invalidos" });
    await expect(
      marcarEstadoEnvio(env.workerDb, { mensajeId: r.mensajeId, estado: "pendiente" as never }),
    ).rejects.toMatchObject({ codigo: "datos_invalidos" });
    await expect(
      marcarEstadoEnvio(env.workerDb, { mensajeId: randomUUID(), estado: "enviado" }),
    ).rejects.toMatchObject({ codigo: "mensaje_no_encontrado" });
    const r2 = await registrarMensajeSaliente(env.workerDb, {
      conversacionId,
      tipo: "texto",
      contenido: "dos",
      ahora: mas(2000),
    });
    if (!r2.enviar) throw new Error("debía enviar");
    await marcarEstadoEnvio(env.workerDb, { mensajeId: r2.mensajeId, estado: "cancelado" });
    expect(
      await constraintDe(
        env.q("update mensaje set estado_envio = 'enviado' where id = $1", [r2.mensajeId]),
      ),
    ).toBe("mensaje_estado_envio");
  });

  it("worker: puede completar el texto de un audio una sola vez y nada más del mensaje", async () => {
    const t = await env.crearTenant();
    const a = await entrante(t, { tipo: "audio", contenido: null });
    await env.asWorker("update mensaje set contenido = 'transcripción' where id = $1", [
      a.mensajeId,
    ]);
    expect(
      (await env.q("select contenido from mensaje where id = $1", [a.mensajeId]))[0]?.contenido,
    ).toBe("transcripción");
    expect(
      await constraintDe(
        env.asWorker("update mensaje set contenido = 'otra' where id = $1", [a.mensajeId]),
      ),
    ).toBe("mensaje_inmutable");
    expect(
      await sqlstate(env.asWorker("update mensaje set autor = 'bot' where id = $1", [a.mensajeId])),
    ).toBe("42501");
    expect(
      await sqlstate(
        env.asWorker("update mensaje set creado_at = now() where id = $1", [a.mensajeId]),
      ),
    ).toBe("42501");
    expect(await sqlstate(env.asWorker("delete from mensaje where id = $1", [a.mensajeId]))).toBe(
      "42501",
    );
    expect(
      await sqlstate(
        env.asWorker("update mensaje set wa_message_id = 'otro' where id = $1", [a.mensajeId]),
      ),
    ).toBe("23514");
  });

  it("turnia_app (staff y owner) no edita ni borra mensajes de una conversación viva", async () => {
    const t = await env.crearTenant();
    const a = await entrante(t);
    for (const quien of [t.staff, t.owner]) {
      const app = env.asApp(t.negocioId, quien);
      expect(await sqlstate(app("delete from mensaje where id = $1", [a.mensajeId]))).toBe("42501");
      const wipe = await sqlstate(
        app("update mensaje set contenido = null where id = $1", [a.mensajeId]),
      );
      // staff: la política lo rechaza (0 filas o 42501); owner: el guard (el cliente no está borrado)
      if (quien === t.staff) expect([undefined, "42501"]).toContain(wipe);
      else expect(wipe).toBe("23514");
      expect(
        await sqlstate(app("update mensaje set tipo = 'otro' where id = $1", [a.mensajeId])),
      ).toBe("42501");
    }
    expect(
      (await env.q("select contenido from mensaje where id = $1", [a.mensajeId]))[0]?.contenido,
    ).toBe("hola");
  });
});

describe("carreras: derivación/toma vs respuesta del bot, devolución vs respuesta de la persona", () => {
  it("si la toma ya hizo commit, la respuesta del bot espera y NO envía (orden determinista)", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const client = await env.adminPool.connect();
    try {
      await client.query("begin");
      await client.query(
        "update conversacion set estado = 'humano', derivada_at = now(), derivada_motivo = 'x' where id = $1",
        [conversacionId],
      );
      const bot = registrarMensajeSaliente(env.workerDb, {
        conversacionId,
        tipo: "texto",
        contenido: "hola",
        ahora: mas(1000),
      });
      await new Promise((r) => setTimeout(r, 300)); // el bot queda esperando el lock de la fila
      await client.query("commit");
      expect(await bot).toEqual({ enviar: false, motivo: "humano" });
    } finally {
      client.release();
    }
    expect(
      await env.q("select 1 from mensaje where conversacion_id = $1 and direccion = 'saliente'", [
        conversacionId,
      ]),
    ).toHaveLength(0);
  });

  it("si el bot ya registró su respuesta, la toma espera a ese commit y queda ordenada DESPUÉS (nunca se cuela otra del bot)", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const wclient = await env.workerPool.connect();
    try {
      await wclient.query("begin");
      await wclient.query(
        `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, estado_envio, creado_at)
         values ($1, $2, 'saliente', 'bot', 'texto', 'respuesta', 'pendiente', $3)`,
        [conversacionId, t.negocioId, AHORA],
      );
      let tomo = false;
      const toma = tomarConversacion(env.appDb, ctxOwner(t), {
        conversacionId,
        ahora: mas(1000),
      }).then((r) => {
        tomo = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(tomo).toBe(false); // espera al commit del bot
      await wclient.query("commit");
      expect(await toma).toMatchObject({ estado: "humano" });
    } finally {
      wclient.release();
    }
    // desde ahora el bot no puede enviar más
    expect(
      await registrarMensajeSaliente(env.workerDb, {
        conversacionId,
        tipo: "texto",
        contenido: "otra",
        ahora: mas(2000),
      }),
    ).toEqual({ enviar: false, motivo: "humano" });
    expect(
      await env.q("select 1 from mensaje where conversacion_id = $1 and autor = 'bot'", [
        conversacionId,
      ]),
    ).toHaveLength(1);
  });

  it("20 carreras tomar ∥ respuesta del bot: nunca hay mensaje del bot sin que se haya aceptado, y siempre queda en 'humano'", async () => {
    for (let i = 0; i < 20; i++) {
      const t = await env.crearTenant();
      const { conversacionId } = await entrante(t);
      const [bot, toma] = await Promise.all([
        registrarMensajeSaliente(env.workerDb, {
          conversacionId,
          tipo: "texto",
          contenido: "hola",
          ahora: mas(1000),
        }),
        tomarConversacion(env.appDb, ctxOwner(t), { conversacionId, ahora: mas(1000) }),
      ]);
      expect(toma.estado).toBe("humano");
      const n = (
        await env.q("select 1 from mensaje where conversacion_id = $1 and autor = 'bot'", [
          conversacionId,
        ])
      ).length;
      expect(n).toBe(bot.enviar ? 1 : 0);
      expect(
        (await env.q("select estado from conversacion where id = $1", [conversacionId]))[0]?.estado,
      ).toBe("humano");
    }
  });

  it("20 carreras devolver ∥ respuesta de la persona: lo aceptado coincide con lo guardado", async () => {
    for (let i = 0; i < 20; i++) {
      const t = await env.crearTenant();
      const { conversacionId } = await entrante(t);
      await tomarConversacion(env.appDb, ctxStaff(t), { conversacionId, ahora: AHORA });
      const [persona, dev] = await Promise.allSettled([
        responderComoPersona(env.appDb, ctxStaff(t), {
          conversacionId,
          contenido: "hola",
          ahora: mas(1000),
        }),
        devolverAlBot(env.appDb, ctxOwner(t), { conversacionId }),
      ]);
      expect(dev.status).toBe("fulfilled");
      if (persona.status === "rejected")
        expect(persona.reason).toMatchObject({ codigo: "no_esta_en_humano" });
      const n = (
        await env.q("select 1 from mensaje where conversacion_id = $1 and autor = 'persona'", [
          conversacionId,
        ])
      ).length;
      expect(n).toBe(persona.status === "fulfilled" ? 1 : 0);
      expect(
        (await env.q("select estado from conversacion where id = $1", [conversacionId]))[0]?.estado,
      ).toBe("bot");
    }
  });

  it("derivar ∥ tomar ∥ mensaje entrante: la conversación queda coherente en 'humano' y no se pierde ningún mensaje", async () => {
    for (let i = 0; i < 10; i++) {
      const t = await env.crearTenant();
      const telefono = tel();
      const { conversacionId } = await entrante(t, { telefono });
      const rs = await Promise.all([
        derivarConversacion(env.workerDb, { conversacionId, motivo: "x", ahora: mas(1000) }),
        tomarConversacion(env.appDb, ctxOwner(t), { conversacionId, ahora: mas(1000) }),
        entrante(t, { telefono, ahora: mas(1000) }),
      ]);
      expect(rs[2].duplicado).toBe(false);
      const [c] = await env.q("select estado, tomada_por from conversacion where id = $1", [
        conversacionId,
      ]);
      expect(c).toEqual({ estado: "humano", tomada_por: t.owner });
      expect(
        await env.q("select 1 from mensaje where conversacion_id = $1", [conversacionId]),
      ).toHaveLength(2);
    }
  });
});

describe("bandeja: listar y leer conversaciones (miembros, aislado por negocio)", () => {
  it("lista las del negocio activo con cliente y último mensaje, filtra por estado y excluye clientes borrados", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const c1 = await entrante(a, {
      telefono: "+5491100000001",
      contenido: "primero",
      ahora: AHORA,
    });
    const c2 = await entrante(a, {
      telefono: "+5491100000002",
      contenido: "segundo",
      ahora: mas(5000),
    });
    const c3 = await entrante(a, {
      telefono: "+5491100000003",
      contenido: "tercero",
      ahora: mas(9000),
    });
    await entrante(b, { contenido: "de otro negocio" });
    await derivarConversacion(env.workerDb, {
      conversacionId: c2.conversacionId,
      motivo: "cliente_pide_persona",
      ahora: mas(6000),
    });

    const todas = await listarConversaciones(env.appDb, ctxStaff(a), {});
    expect(todas.map((c) => c.id)).toEqual([
      c3.conversacionId,
      c2.conversacionId,
      c1.conversacionId,
    ]);
    expect(todas[0]).toMatchObject({
      estado: "bot",
      clienteTelefono: "+5491100000003",
      clienteNombre: "Cecilia",
      ultimoMensaje: { contenido: "tercero", direccion: "entrante" },
    });
    const humano = await listarConversaciones(env.appDb, ctxOwner(a), { estado: "humano" });
    expect(humano.map((c) => c.id)).toEqual([c2.conversacionId]);
    expect(humano[0]).toMatchObject({ derivadaMotivo: "cliente_pide_persona", tomadaPor: null });
    expect(await listarConversaciones(env.appDb, ctxOwner(a), { limite: 1 })).toHaveLength(1);

    await borrarCliente(env.appDb, ctxOwner(a), { clienteId: c1.clienteId, ahora: mas(10_000) });
    expect((await listarConversaciones(env.appDb, ctxOwner(a), {})).map((c) => c.id)).toEqual([
      c3.conversacionId,
      c2.conversacionId,
    ]);
    expect(await obtenerConversacion(env.appDb, ctxOwner(a), c1.conversacionId, {})).toBeNull();
    // aislamiento
    expect(
      (await listarConversaciones(env.appDb, ctxOwner(b), {})).every(
        (c) => ![c1, c2, c3].some((x) => x.conversacionId === c.id),
      ),
    ).toBe(true);
    expect(
      await listarConversaciones(env.appDb, { usuarioId: b.owner, negocioId: a.negocioId }, {}),
    ).toEqual([]);
  });

  it("obtenerConversacion devuelve los mensajes en orden (los últimos N); otro negocio recibe null", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const telefono = tel();
    const e1 = await entrante(a, { telefono, contenido: "uno", ahora: AHORA });
    await registrarMensajeSaliente(env.workerDb, {
      conversacionId: e1.conversacionId,
      tipo: "texto",
      contenido: "dos",
      ahora: mas(1000),
    });
    await entrante(a, { telefono, contenido: "tres", ahora: mas(2000) });
    await registrarMensajeSaliente(env.workerDb, {
      conversacionId: e1.conversacionId,
      tipo: "texto",
      contenido: "cuatro",
      ahora: mas(3000),
    });
    const v = await obtenerConversacion(env.appDb, ctxStaff(a), e1.conversacionId, {});
    expect(v?.mensajes.map((m) => m.contenido)).toEqual(["uno", "dos", "tres", "cuatro"]);
    expect(v?.mensajes.map((m) => m.autor)).toEqual(["cliente", "bot", "cliente", "bot"]);
    expect(v).toMatchObject({ estado: "bot", clienteTelefono: telefono });
    const ultimos = await obtenerConversacion(env.appDb, ctxStaff(a), e1.conversacionId, {
      limiteMensajes: 2,
    });
    expect(ultimos?.mensajes.map((m) => m.contenido)).toEqual(["tres", "cuatro"]);
    expect(await obtenerConversacion(env.appDb, ctxOwner(b), e1.conversacionId, {})).toBeNull();
    expect(await obtenerConversacion(env.appDb, ctxOwner(a), randomUUID(), {})).toBeNull();
    // el worker lee el historial para el bot (sin tenant)
    expect(
      (
        await listarMensajesRecientes(env.workerDb, {
          conversacionId: e1.conversacionId,
          limite: 3,
        })
      ).map((m) => m.contenido),
    ).toEqual(["dos", "tres", "cuatro"]);
  });

  it("RLS con SQL directo: el otro negocio ve 0 filas de conversacion y mensaje; el worker lee todo pero no tablas ajenas", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const e = await entrante(a);
    const bApp = env.asApp(b.negocioId, b.owner);
    expect(await bApp("select 1 from conversacion where id = $1", [e.conversacionId])).toHaveLength(
      0,
    );
    expect(
      await bApp("select 1 from mensaje where conversacion_id = $1", [e.conversacionId]),
    ).toHaveLength(0);
    expect(await bApp("select 1 from cliente where id = $1", [e.clienteId])).toHaveLength(0);
    const aApp = env.asApp(a.negocioId, a.staff);
    expect(
      await aApp("select 1 from mensaje where conversacion_id = $1", [e.conversacionId]),
    ).toHaveLength(1);
    // intruso: usuario de b con negocio activo a
    const intruso = env.asApp(a.negocioId, b.owner);
    expect(
      await intruso("select 1 from conversacion where id = $1", [e.conversacionId]),
    ).toHaveLength(0);
    expect(
      await env.asWorker("select 1 from mensaje where conversacion_id = $1", [e.conversacionId]),
    ).toHaveLength(1);
    expect(await sqlstate(env.asWorker("select email from usuario limit 1"))).toBe("42501");
    // Fase 6: del profesional el worker lee solo (id, negocio_id, nombre); el resto de sus columnas y de servicio sigue vedado.
    expect(await sqlstate(env.asWorker("select dias_franco from profesional limit 1"))).toBe(
      "42501",
    );
    expect(await sqlstate(env.asWorker("select duracion_min from servicio limit 1"))).toBe("42501");
  });
});

describe("ventana de 24 h aplicada por la base (SQL directo, defensa en profundidad)", () => {
  const insertar = (autor: "bot" | "persona", tipo: string, creado: Date, usuario?: string) =>
    `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, estado_envio, creado_at${
      usuario ? ", usuario_id" : ""
    })
     values ($1, $2, 'saliente', '${autor}', '${tipo}', 'x', 'pendiente', '${creado.toISOString()}'${
       usuario ? `, '${usuario}'` : ""
     })`;
  const cuenta = async (conversacionId: string) =>
    (await env.q("select 1 from mensaje where conversacion_id = $1", [conversacionId])).length;

  it("el worker no puede insertar texto ni link_sena libres fuera de la ventana; las plantillas sí", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    const args = [conversacionId, t.negocioId];
    const antes = await cuenta(conversacionId);
    for (const tipo of ["texto", "link_sena"]) {
      for (const creado of [
        mas(VENTANA_MENSAJES_MS),
        mas(VENTANA_MENSAJES_MS + 3_600_000),
        mas(-6 * 60_000),
      ]) {
        expect(
          await constraintDe(env.asWorker(insertar("bot", tipo, creado), args)),
          `${tipo} ${creado.toISOString()}`,
        ).toBe("mensaje_fuera_de_ventana");
      }
    }
    expect(await cuenta(conversacionId)).toBe(antes);
    // dentro de la ventana (con la tolerancia de 5 min del core), sí
    for (const tipo of ["texto", "link_sena"]) {
      for (const creado of [mas(0), mas(VENTANA_MENSAJES_MS - 1), mas(-4 * 60_000)]) {
        await env.asWorker(insertar("bot", tipo, creado), args);
      }
    }
    expect(await cuenta(conversacionId)).toBe(antes + 6);
    // plantilla: siempre
    await env.asWorker(insertar("bot", "plantilla", mas(10 * VENTANA_MENSAJES_MS)), args);
    expect(await cuenta(conversacionId)).toBe(antes + 7);
  });

  it("la app tampoco puede insertar texto de persona fuera de la ventana", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    await derivarConversacion(env.workerDb, { conversacionId, motivo: "x", ahora: AHORA });
    const staff = env.asApp(t.negocioId, t.staff);
    const args = [conversacionId, t.negocioId];
    const antes = await cuenta(conversacionId);
    expect(
      await constraintDe(
        staff(insertar("persona", "texto", mas(VENTANA_MENSAJES_MS), t.staff), args),
      ),
    ).toBe("mensaje_fuera_de_ventana");
    expect(await cuenta(conversacionId)).toBe(antes);
    await staff(insertar("persona", "texto", mas(VENTANA_MENSAJES_MS - 1), t.staff), args);
    expect(await cuenta(conversacionId)).toBe(antes + 1);
  });

  it("la ventana se mide con el último mensaje del cliente: uno nuevo la reabre", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const { conversacionId } = await entrante(t, { telefono });
    const args = [conversacionId, t.negocioId];
    const tarde = mas(VENTANA_MENSAJES_MS + 60_000);
    expect(await sqlstate(env.asWorker(insertar("bot", "texto", tarde), args))).toBe("23514");
    await entrante(t, { telefono, ahora: mas(VENTANA_MENSAJES_MS) });
    await env.asWorker(insertar("bot", "texto", tarde), args);
  });

  it("las funciones de la API siguen devolviendo fuera_de_ventana sin escribir", async () => {
    const t = await env.crearTenant();
    const { conversacionId } = await entrante(t);
    expect(
      await registrarMensajeSaliente(env.workerDb, {
        conversacionId,
        tipo: "texto",
        contenido: "hola",
        ahora: mas(VENTANA_MENSAJES_MS),
      }),
    ).toEqual({ enviar: false, motivo: "fuera_de_ventana" });
    expect(await cuenta(conversacionId)).toBe(1);
  });
});

describe("duplicado entrante en carrera: no mueve la ventana ni el contacto", () => {
  it("una reentrega con un `ahora` posterior que espera al original no deja rastro", async () => {
    const t = await env.crearTenant();
    const telefono = tel();
    const primero = await entrante(t, { telefono });
    const waMessageId = `wamid.${randomUUID()}`;
    // El "original" todavía no hizo commit: tiene el wa_message_id, pero la reentrega no lo ve.
    const original = await env.workerPool.connect();
    try {
      await original.query("begin");
      const { rows } = await original.query(
        `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, wa_message_id, creado_at)
         values ($1, $2, 'entrante', 'cliente', 'texto', 'hola', $3, $4) returning id`,
        [primero.conversacionId, t.negocioId, waMessageId, AHORA],
      );
      const originalId = rows[0].id as string;
      const reentrega = entrante(t, { telefono, waMessageId, ahora: mas(3 * 3_600_000) });
      // esperar a que la reentrega quede bloqueada en el insert del mensaje
      for (let i = 0; i < 100; i++) {
        const [w] = await env.q(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        );
        if ((w?.n as number) > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await original.query("commit");
      const r = await reentrega;
      expect(r).toMatchObject({
        duplicado: true,
        debeResponderBot: false,
        clienteNuevo: false,
        mensajeId: originalId,
        conversacionId: primero.conversacionId,
        clienteId: primero.clienteId,
      });
    } finally {
      await original.query("rollback").catch(() => {});
      original.release();
    }
    const [c] = await env.q("select ultimo_contacto_at from cliente where id = $1", [
      primero.clienteId,
    ]);
    const [v] = await env.q("select ultimo_mensaje_cliente_at from conversacion where id = $1", [
      primero.conversacionId,
    ]);
    expect(c?.ultimo_contacto_at).toEqual(AHORA);
    expect(v?.ultimo_mensaje_cliente_at).toEqual(AHORA);
  });
});
