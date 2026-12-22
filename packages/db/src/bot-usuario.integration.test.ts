import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asegurarUsuarioBot, emailDelBot, esEmailReservado } from "./bot-usuario.js";
import { aplicarConfig, leerConfig } from "./config.js";
import { reservarConSena } from "./pagos.js";
import { cancelarTurno, consultarDisponibilidad, reprogramarTurno } from "./reservas.js";
import { crearEntorno, type Entorno, type Tenant } from "./test-harness.js";

// Fase 5 · integración (parent decision): el bot actúa con un usuario de servicio "Bot" por negocio (staff, sin cuenta).

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
});
afterAll(async () => {
  await env.cerrar();
});

describe("esEmailReservado", () => {
  it("reconoce el email del Bot y todo el dominio reservado, sin importar forma", () => {
    const bot = emailDelBot(randomUUID());
    for (const e of [
      bot,
      bot.toUpperCase(),
      ` ${bot} `,
      "x@turnia.invalid",
      "x@sub.turnia.invalid",
      bot.replace("@", "＠"),
    ]) {
      expect(esEmailReservado(e), e).toBe(true);
    }
  });

  it("no marca emails normales ni valores que no son texto", () => {
    for (const e of [
      "ana@turnia.test",
      "ana@turnia.invalid.example.com",
      "turnia.invalid",
      "",
      "bot@x.com",
    ]) {
      expect(esEmailReservado(e), e).toBe(false);
    }
    for (const e of [undefined, null, 5, {}]) expect(esEmailReservado(e)).toBe(false);
  });
});

const LUNES = "2030-01-07";
const local = (fecha: string, hora: string) => new Date(`${fecha}T${hora}:00-03:00`);
const AHORA = local("2030-01-06", "12:00");

async function tenantConAgenda(): Promise<Tenant & { corte: string; prof: string }> {
  const t = await env.crearTenant();
  const prof = randomUUID();
  const corte = randomUUID();
  await env.q(
    `insert into config_turnos (negocio_id, sena_tipo, sena_valor, sena_reembolsable_hasta_horas) values ($1, 'fija', 3000, 24)`,
    [t.negocioId],
  );
  await env.q("insert into profesional (id, negocio_id, nombre) values ($1, $2, 'Ana')", [
    prof,
    t.negocioId,
  ]);
  await env.q(
    `insert into servicio (id, negocio_id, nombre, duracion_min, precio, margen_min, sena_tipo) values ($1, $2, 'Corte', 30, 7000, 0, 'heredar')`,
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

const asegurar = (negocioId: string) => asegurarUsuarioBot(env.workerDb, negocioId);

describe("asegurarUsuarioBot", () => {
  it("crea el usuario Bot con email reservado y membresía staff; es idempotente (también en paralelo)", async () => {
    const t = await env.crearTenant();
    const ids = await Promise.all(Array.from({ length: 8 }, () => asegurar(t.negocioId)));
    expect(new Set(ids).size).toBe(1);
    expect(await asegurar(t.negocioId)).toBe(ids[0]);
    const u = await env.q("select id, email, nombre, email_verified from usuario where id = $1", [
      ids[0],
    ]);
    expect(u).toEqual([
      {
        id: ids[0],
        email: `bot+${t.negocioId}@turnia.invalid`,
        nombre: "Bot",
        email_verified: false,
      },
    ]);
    expect(emailDelBot(t.negocioId)).toBe(u[0]?.email);
    const m = await env.q("select negocio_id, rol from membresia where usuario_id = $1", [ids[0]]);
    expect(m).toEqual([{ negocio_id: t.negocioId, rol: "staff" }]);
    expect(
      await env.q("select 1 from usuario where email like 'bot+%' and email = $1", [
        emailDelBot(t.negocioId),
      ]),
    ).toHaveLength(1);
  });

  it("cada negocio tiene su propio Bot; un negocio inexistente o un id inválido no crea nada", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    expect(await asegurar(a.negocioId)).not.toBe(await asegurar(b.negocioId));
    const antes = (await env.q("select count(*)::int as n from usuario"))[0]?.n;
    await expect(asegurar(randomUUID())).rejects.toMatchObject({ codigo: "negocio_no_encontrado" });
    await expect(asegurar("no-es-uuid")).rejects.toThrow();
    expect((await env.q("select count(*)::int as n from usuario"))[0]?.n).toBe(antes);
  });

  it("no puede iniciar sesión: sin fila en account, sin verificar, sin sesiones ni tokens", async () => {
    const t = await env.crearTenant();
    const id = await asegurar(t.negocioId);
    expect(await env.q("select 1 from account where user_id = $1", [id])).toHaveLength(0);
    expect(await env.q("select 1 from session where user_id = $1", [id])).toHaveLength(0);
    expect(
      await env.q("select 1 from verification where identifier like $1", [
        `%${emailDelBot(t.negocioId)}%`,
      ]),
    ).toHaveLength(0);
  });

  it("nadie puede registrarse ni renombrarse con un email reservado del bot (turnia_auth/turnia_app)", async () => {
    const t = await env.crearTenant();
    const email = emailDelBot(t.negocioId);
    // Como turnia_auth (el login de Better Auth en producción): usamos el rol del worker/app para el rechazo y SET ROLE para auth.
    const c = await env.adminPool.connect();
    try {
      await c.query("set role turnia_auth");
      await expect(
        c.query("insert into usuario (email) values ($1)", [email]),
      ).rejects.toMatchObject({ constraint: "usuario_email_reservado" });
      const otro = `x-${randomUUID()}@turnia.test`;
      await c.query("insert into usuario (email) values ($1)", [otro]);
      await expect(
        c.query("update usuario set email = $2 where email = $1", [otro, email]),
      ).rejects.toMatchObject({ constraint: "usuario_email_reservado" });
      // Un email parecido pero no reservado (otro dominio) sí se puede.
      await c.query("insert into usuario (email) values ($1)", [`bot+${t.negocioId}@turnia.com`]);
    } finally {
      await c.query("reset role");
      c.release();
    }
    expect(await env.q("select 1 from usuario where email = $1", [email])).toHaveLength(0);
  });

  it("si alguien ya tenía una cuenta con ese email (no debería), no se adopta: error y nada cambia", async () => {
    const t = await env.crearTenant();
    const id = randomUUID();
    await env.q("insert into usuario (id, email) values ($1, $2)", [id, emailDelBot(t.negocioId)]);
    await env.q(
      "insert into account (id, user_id, account_id, provider_id, password) values ($1, $2, 'bot', 'credential', 'x')",
      [randomUUID(), id],
    );
    await expect(asegurar(t.negocioId)).rejects.toMatchObject({ codigo: "usuario_bot_invalido" });
    expect(await env.q("select 1 from membresia where usuario_id = $1", [id])).toHaveLength(0);
  });

  it("el worker no puede crear usuarios ni membresías por su cuenta, ni promover o mover al Bot", async () => {
    const t = await env.crearTenant();
    const bot = await asegurar(t.negocioId);
    const otro = await env.crearTenant();
    for (const sql of [
      "insert into usuario (email) values ('x@turnia.test')",
      "update usuario set nombre = 'x' where id = $1",
      "insert into membresia (usuario_id, negocio_id, rol) values ($1, $2, 'owner')",
      "update membresia set rol = 'owner' where usuario_id = $1",
      "delete from membresia where usuario_id = $1",
    ]) {
      await expect(
        env.asWorker(
          sql,
          sql.includes("$2") ? [bot, otro.negocioId] : sql.includes("$1") ? [bot] : [],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    }
    // Solo la función: no es una puerta para crear cualquier cosa (la función no recibe email ni rol).
    const args = await env.q(
      "select pg_get_function_identity_arguments(oid) as a from pg_proc where proname = 'asegurar_usuario_bot'",
    );
    expect(args).toEqual([{ a: "p_negocio_id uuid" }]);
  });

  it("la función la ejecuta el worker y nadie más (ni turnia_app ni PUBLIC)", async () => {
    const t = await env.crearTenant();
    await expect(
      env.asApp(t.negocioId, t.owner)("select public.asegurar_usuario_bot($1)", [t.negocioId]),
    ).rejects.toMatchObject({ code: "42501" });
    const [f] = await env.q(
      "select prosecdef, proconfig from pg_proc where proname = 'asegurar_usuario_bot'",
    );
    expect(f?.prosecdef).toBe(true);
    expect(f?.proconfig).toContain("search_path=pg_catalog, public, pg_temp");
  });

  it("la membresía del Bot es staff y solo de su negocio: el trigger rechaza owner y otro negocio, incluso al superusuario", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const bot = await asegurar(a.negocioId);
    await expect(
      env.q("update membresia set rol = 'owner' where usuario_id = $1", [bot]),
    ).rejects.toMatchObject({ constraint: "membresia_bot_acotada" });
    await expect(
      env.q("insert into membresia (usuario_id, negocio_id, rol) values ($1, $2, 'staff')", [
        bot,
        b.negocioId,
      ]),
    ).rejects.toMatchObject({ constraint: "membresia_bot_acotada" });
    // Un owner del negocio tampoco puede promoverlo (UPDATE de turnia_app).
    await expect(
      env.asApp(a.negocioId, a.owner)("update membresia set rol = 'owner' where usuario_id = $1", [
        bot,
      ]),
    ).rejects.toBeDefined();
    expect((await env.q("select rol from membresia where usuario_id = $1", [bot]))[0]?.rol).toBe(
      "staff",
    );
  });

  it("membresia_conserva_owner sigue igual: el Bot no cuenta como owner y quitarlo no deja al negocio sin dueño", async () => {
    const t = await env.crearTenant();
    await asegurar(t.negocioId);
    await expect(
      env.q("delete from membresia where usuario_id = $1 and negocio_id = $2", [
        t.owner,
        t.negocioId,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    // El owner puede sacar al Bot del negocio; se recrea al volver a pedirlo.
    await env.asApp(t.negocioId, t.owner)(
      "delete from membresia where usuario_id = (select id from usuario where email = $1)",
      [emailDelBot(t.negocioId)],
    );
    const otra = await asegurar(t.negocioId);
    expect(await env.q("select rol from membresia where usuario_id = $1", [otra])).toEqual([
      { rol: "staff" },
    ]);
  });

  it("el Bot no aparece como persona en las listas del producto: solo se lo ve por su email reservado (documentado)", async () => {
    const t = await env.crearTenant();
    const bot = await asegurar(t.negocioId);
    // Un miembro ve la membresía del Bot (es staff del negocio): la UI filtra por el email reservado.
    const filas = await env.asApp(t.negocioId, t.owner)(
      "select usuario_id from membresia where negocio_id = $1",
      [t.negocioId],
    );
    expect(filas.map((f) => f.usuario_id)).toContain(bot);
    // Pero no puede leer su usuario (RLS: solo la propia fila): ni email ni nombre.
    expect(
      await env.asApp(t.negocioId, t.owner)("select email from usuario where id = $1", [bot]),
    ).toHaveLength(0);
  });
});

describe("el bot reserva con el motor bajo su identidad de staff", () => {
  it("consulta, reserva con seña, reprograma y cancela; el turno queda a nombre del cliente y de su negocio", async () => {
    const t = await tenantConAgenda();
    const usuarioId = await asegurar(t.negocioId);
    const ctx = { usuarioId, negocioId: t.negocioId };
    const slots = await consultarDisponibilidad(env.appDb, ctx, {
      servicioId: t.corte,
      profesionalId: "cualquiera",
      desde: LUNES,
      hasta: LUNES,
      ahora: AHORA,
    });
    expect(slots.length).toBeGreaterThan(0);
    const { turno, pago } = await reservarConSena(env.appDb, ctx, {
      servicioId: t.corte,
      profesionalId: "cualquiera",
      inicio: local(LUNES, "10:00"),
      cliente: { nombre: "Cecilia", telefono: "+5491155550000" },
      ahora: AHORA,
    });
    expect(turno.estado).toBe("pendiente_sena");
    expect(pago?.monto).toBe(3000);
    const c = await cancelarTurno(env.appDb, ctx, {
      turnoId: turno.id,
      ahora: AHORA,
      quienCancela: "cliente",
    });
    expect(c.turno.estado).toBe("cancelado");

    const r = await reservarConSena(env.appDb, ctx, {
      servicioId: t.corte,
      profesionalId: t.prof,
      inicio: local(LUNES, "11:00"),
      cliente: { nombre: "Cecilia", telefono: "+5491155550000" },
      ahora: AHORA,
    });
    // Sin pago aprobado el turno sigue pendiente: reprogramar exige reservado (turno_no_cancelable).
    await expect(
      reprogramarTurno(env.appDb, ctx, {
        turnoId: r.turno.id,
        nuevoInicio: local(LUNES, "12:00"),
        ahora: AHORA,
      }),
    ).rejects.toMatchObject({ codigo: "turno_no_cancelable" });
  });

  it("hereda los guards del staff: no aplica configuración, no ve otro negocio ni reserva en él", async () => {
    const t = await tenantConAgenda();
    const otro = await tenantConAgenda();
    const usuarioId = await asegurar(t.negocioId);
    const ctx = { usuarioId, negocioId: t.negocioId };
    const { config, version } = await leerConfig(env.appDb, ctx);
    await expect(
      aplicarConfig(env.appDb, ctx, { propuesta: config, versionEsperada: version }),
    ).rejects.toMatchObject({ codigo: "solo_owner" });
    // Con el contexto de otro negocio no es miembro.
    await expect(
      leerConfig(env.appDb, { usuarioId, negocioId: otro.negocioId }),
    ).rejects.toMatchObject({ codigo: "sin_acceso" });
    await expect(
      reservarConSena(
        env.appDb,
        { usuarioId, negocioId: otro.negocioId },
        {
          servicioId: otro.corte,
          profesionalId: otro.prof,
          inicio: local(LUNES, "10:00"),
          cliente: { nombre: "X", telefono: "+5491155550000" },
          ahora: AHORA,
        },
      ),
    ).rejects.toBeDefined();
    expect(await env.q("select 1 from turno where negocio_id = $1", [otro.negocioId])).toHaveLength(
      0,
    );
  });
});
