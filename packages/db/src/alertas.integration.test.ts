import { createHmac, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AlertasError,
  confirmarCelular,
  generarVerificacionCelular,
  guardarAlertas,
  hashDeCodigoVerificacion,
  leerAlertas,
  leerAlertasDelNegocio,
  listarNegociosParaResumenes,
  notificacionEnviada,
  pedirVerificacionCelular,
  reclamarNotificacion,
  registrarConfirmacionRecordatorio,
  resolverSecretoCodigo,
  VERIFICACION_INTENTOS_MAXIMO,
  VERIFICACION_PEDIDOS_DIARIOS_MAXIMO,
  ZONA_HORARIA_POR_DEFECTO,
} from "./alertas.js";
import {
  constraintDe,
  crearEntorno,
  type Entorno,
  sembrarAgenda,
  sembrarCliente,
  sembrarTurno,
  sqlstate,
  type Tenant,
} from "./test-harness.js";

// Fase 6 · T2 (S3, S6, S10, S8): preferencias de alertas, celular del dueño verificado con código hasheado,
// registro de notificaciones enviadas (una vez) y confirmación del recordatorio. Matriz owner / staff / worker.

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
}, 60_000);
afterAll(async () => {
  await env.cerrar();
});

const owner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const staff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });
const CELULAR = "+5491155550000";
/** El "WhatsApp" del negocio: lo que el worker mandaría al celular del dueño. */
const enviados: { celular: string; codigo: string; claveEnvio: string }[] = [];
const codigoMalo = (bueno: string) => (bueno === "000000" ? "000001" : "000000");

async function codigoDeError(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return e instanceof AlertasError ? e.codigo : `otro:${String(e)}`;
  }
  return undefined;
}

/**
 * Flujo completo de S6 con un sender falso: el owner pide (la web), el worker genera el código, reclama el envío y lo manda al
 * celular (aquí `enviados`). Devuelve el código que recibió el celular.
 */
async function pedirYEntregar(t: Tenant, opciones?: { secreto?: string }): Promise<string> {
  const pedido = await pedirVerificacionCelular(env.appDb, owner(t), opciones);
  const gen = await generarVerificacionCelular(
    env.workerDb,
    { negocioId: t.negocioId, pedidoId: pedido.pedidoId },
    opciones,
  );
  if (gen.resultado !== "ok") throw new Error(`no se generó el código: ${gen.resultado}`);
  const { nuevo } = await reclamarNotificacion(env.workerDb, {
    negocioId: t.negocioId,
    tipo: "verificacion",
    clave: gen.claveEnvio,
    ahora: new Date(),
  });
  if (!nuevo) throw new Error("envío ya reclamado");
  enviados.push({ celular: gen.celular, codigo: gen.codigo, claveEnvio: gen.claveEnvio });
  return gen.codigo;
}

/** Deja al negocio con celular cargado y un código entregado; devuelve el código. */
async function conCodigo(t: Tenant, celular = CELULAR): Promise<string> {
  await guardarAlertas(env.appDb, owner(t), { celular });
  return pedirYEntregar(t);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("preferencias de alertas (S3, S7)", () => {
  it("sin fila devuelve los valores por defecto, igual para owner y staff; el staff no ve el celular", async () => {
    const t = await env.crearTenant();
    const esperadas = {
      senaRecibida: true,
      turnoCancelado: true,
      resumenDiario: true,
      resumenDiarioHora: 8,
      resumenSemanal: false,
      resumenSemanalDia: 1,
      resumenSemanalHora: 9,
      algoAndaMal: true,
      recordatorioHora: 10,
    };
    const o = await leerAlertas(env.appDb, owner(t));
    expect(o.preferencias).toEqual(esperadas);
    expect(o).toMatchObject({ celular: null, celularVerificado: false });
    const s = await leerAlertas(env.appDb, staff(t));
    expect(s.preferencias).toEqual(esperadas);
    expect(
      await env.q("select 1 from alertas_negocio where negocio_id = $1", [t.negocioId]),
    ).toEqual([]);
  });

  it("el owner guarda toggles, horas y celular; un guardado parcial no pisa lo demás; el staff lee los toggles pero no el celular", async () => {
    const t = await env.crearTenant();
    const g = await guardarAlertas(env.appDb, owner(t), {
      senaRecibida: false,
      resumenDiarioHora: 7,
      resumenSemanal: true,
      resumenSemanalDia: 5,
      resumenSemanalHora: 18,
      celular: CELULAR,
    });
    expect(g.preferencias).toMatchObject({
      senaRecibida: false,
      turnoCancelado: true,
      resumenDiarioHora: 7,
      resumenSemanal: true,
      resumenSemanalDia: 5,
      resumenSemanalHora: 18,
    });
    expect(g.celular).toBe(CELULAR);
    const g2 = await guardarAlertas(env.appDb, owner(t), {
      algoAndaMal: false,
      recordatorioHora: 9,
    });
    expect(g2.preferencias).toMatchObject({
      senaRecibida: false,
      algoAndaMal: false,
      recordatorioHora: 9,
      resumenDiarioHora: 7,
    });
    expect(g2.celular).toBe(CELULAR);
    const s = await leerAlertas(env.appDb, staff(t));
    expect(s.preferencias).toEqual(g2.preferencias);
    expect(s.celular).toBeNull();
    expect(s.celularVerificado).toBe(false);
    expect(JSON.stringify(s)).not.toContain("5491155550000");
    // 1:1: una sola fila por negocio
    expect(
      await env.q("select count(*)::int as n from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 1 }]);
  });

  it("el staff no puede guardar (solo_owner) y no cambia nada; otro negocio tampoco", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { senaRecibida: true });
    expect(await codigoDeError(guardarAlertas(env.appDb, staff(t), { senaRecibida: false }))).toBe(
      "solo_owner",
    );
    // el owner de otro negocio operando sobre este negocio_id: no es miembro
    expect(
      await codigoDeError(
        guardarAlertas(
          env.appDb,
          { usuarioId: otro.owner, negocioId: t.negocioId },
          { senaRecibida: false },
        ),
      ),
    ).toBe("solo_owner");
    expect((await leerAlertas(env.appDb, owner(t))).preferencias.senaRecibida).toBe(true);
    // un negocio sin fila: el staff tampoco la crea
    expect(
      await codigoDeError(guardarAlertas(env.appDb, staff(otro), { senaRecibida: false })),
    ).toBe("solo_owner");
    expect(
      await env.q("select 1 from alertas_negocio where negocio_id = $1", [otro.negocioId]),
    ).toEqual([]);
  });

  it("valida horas, día y celular sin escribir nada", async () => {
    const t = await env.crearTenant();
    for (const mala of [
      { resumenDiarioHora: 24 },
      { resumenDiarioHora: -1 },
      { resumenSemanalDia: 7 },
      { resumenSemanalHora: 1.5 },
      { recordatorioHora: 99 },
      { senaRecibida: "si" as unknown as boolean },
      { celular: "abc" },
      { celular: "+0123" },
    ]) {
      expect(await codigoDeError(guardarAlertas(env.appDb, owner(t), mala))).toBe(
        "datos_invalidos",
      );
    }
    expect(
      await env.q("select 1 from alertas_negocio where negocio_id = $1", [t.negocioId]),
    ).toEqual([]);
  });

  it("la base también rechaza horas, días y celulares inválidos (CHECK)", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { senaRecibida: true });
    const raw = env.asApp(t.negocioId, t.owner);
    expect(await constraintDe(raw("update alertas_negocio set resumen_diario_hora = 24"))).toBe(
      "alertas_resumen_diario_hora_check",
    );
    expect(await constraintDe(raw("update alertas_negocio set resumen_semanal_dia = 7"))).toBe(
      "alertas_resumen_semanal_dia_check",
    );
    expect(await constraintDe(raw("update alertas_negocio set recordatorio_hora = -1"))).toBe(
      "alertas_recordatorio_hora_check",
    );
    expect(await constraintDe(raw("update alertas_negocio set celular_dueno = '1155550000'"))).toBe(
      "alertas_celular_check",
    );
  });

  it("matriz de roles sobre la tabla: staff y otro negocio ven 0 filas; el owner no toca el código ni la verificación; el worker solo lee", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const raw = (negocioId: string, usuarioId: string) => env.asApp(negocioId, usuarioId);
    expect(await raw(t.negocioId, t.owner)("select negocio_id from alertas_negocio")).toHaveLength(
      1,
    );
    expect(await raw(t.negocioId, t.staff)("select negocio_id from alertas_negocio")).toHaveLength(
      0,
    );
    expect(
      await raw(t.negocioId, otro.owner)("select negocio_id from alertas_negocio"),
    ).toHaveLength(0);
    expect(
      await raw(otro.negocioId, otro.owner)("select negocio_id from alertas_negocio"),
    ).toHaveLength(0);
    // el staff no escribe: 0 filas actualizadas y el insert se rechaza
    expect(
      await raw(
        t.negocioId,
        t.staff,
      )("update alertas_negocio set algo_anda_mal = false returning 1"),
    ).toHaveLength(0);
    expect(
      await sqlstate(
        raw(otro.negocioId, otro.staff)("insert into alertas_negocio (negocio_id) values ($1)", [
          otro.negocioId,
        ]),
      ),
    ).toBe("42501");
    // el owner no puede tocar ni leer las columnas del código ni marcarse verificado
    const o = raw(t.negocioId, t.owner);
    expect(await sqlstate(o("select codigo_hash from alertas_negocio"))).toBe("42501");
    expect(await sqlstate(o("select codigo_intentos from alertas_negocio"))).toBe("42501");
    expect(await sqlstate(o("select codigo_expira_at from alertas_negocio"))).toBe("42501");
    expect(await sqlstate(o("select * from alertas_negocio"))).toBe("42501");
    expect(await sqlstate(o("update alertas_negocio set celular_verificado_at = now()"))).toBe(
      "42501",
    );
    expect(
      await sqlstate(
        o("update alertas_negocio set codigo_hash = repeat('a', 64), codigo_expira_at = now()"),
      ),
    ).toBe("42501");
    expect(await sqlstate(o("update alertas_negocio set codigo_intentos = 0"))).toBe("42501");
    expect(await sqlstate(o("update alertas_negocio set negocio_id = $1", [otro.negocioId]))).toBe(
      "42501",
    );
    expect(await sqlstate(o("delete from alertas_negocio"))).toBe("42501");
    // el worker lee preferencias y celular, nunca el código, y no escribe
    expect(
      await env.asWorker(
        "select negocio_id, celular_dueno, resumen_diario from alertas_negocio where negocio_id = $1",
        [t.negocioId],
      ),
    ).toHaveLength(1);
    expect(await sqlstate(env.asWorker("select codigo_hash from alertas_negocio"))).toBe("42501");
    expect(await sqlstate(env.asWorker("select codigo_intentos from alertas_negocio"))).toBe(
      "42501",
    );
    expect(await sqlstate(env.asWorker("select * from alertas_negocio"))).toBe("42501");
    expect(await sqlstate(env.asWorker("update alertas_negocio set resumen_diario = false"))).toBe(
      "42501",
    );
    expect(
      await sqlstate(
        env.asWorker("insert into alertas_negocio (negocio_id) values ($1)", [otro.negocioId]),
      ),
    ).toBe("42501");
    expect(await sqlstate(env.asWorker("delete from alertas_negocio"))).toBe("42501");
  });

  it("las funciones definer solo las ejecuta turnia_app; el worker y fuera de un owner reciben 42501", async () => {
    const t = await env.crearTenant();
    const hash = "a".repeat(64);
    expect(await sqlstate(env.asWorker("select * from alertas_preferencias()"))).toBe("42501");
    expect(await sqlstate(env.asWorker("select * from alertas_pedir_verificacion()"))).toBe(
      "42501",
    );
    expect(
      await sqlstate(env.asWorker("select * from alertas_confirmar_verificacion($1)", [hash])),
    ).toBe("42501");
    expect(await sqlstate(env.asWorker("select comparar_constante('a', 'a')"))).toBe("42501");
    const staffRaw = env.asApp(t.negocioId, t.staff);
    expect(await sqlstate(staffRaw("select * from alertas_pedir_verificacion()"))).toBe("42501");
    expect(
      await sqlstate(staffRaw("select * from alertas_confirmar_verificacion($1)", [hash])),
    ).toBe("42501");
    expect(
      await sqlstate(env.asApp(t.negocioId, t.owner)("select comparar_constante('a', 'a')")),
    ).toBe("42501");
    // sin tenant: no devuelve nada
    expect(
      await env.asApp(randomUUID(), randomUUID())("select * from alertas_preferencias()"),
    ).toHaveLength(0);
  });

  it("las funciones definer tienen search_path fijo (pg_temp al final), row_security off y sin EXECUTE para PUBLIC", async () => {
    const f = await env.q(`
      select p.proname, p.prosecdef, p.proconfig::text as config, has_function_privilege('public', p.oid, 'execute') as publico
      from pg_proc p where p.pronamespace = 'public'::regnamespace
        and p.proname in ('alertas_preferencias', 'alertas_pedir_verificacion', 'alertas_generar_verificacion', 'alertas_confirmar_verificacion', 'comparar_constante')
      order by 1`);
    expect(f).toHaveLength(5);
    for (const fn of f) {
      expect(fn.publico).toBe(false);
      expect(String(fn.config)).toContain("search_path=pg_catalog, public, pg_temp");
    }
    for (const fn of f.filter((x) => x.proname !== "comparar_constante")) {
      expect(fn.prosecdef).toBe(true);
      expect(String(fn.config)).toContain("row_security=off");
    }
  });
});

describe("verificación del celular del dueño (S6)", () => {
  it("pedir solo registra el pedido (sin código ni hash); el worker genera el código y la base guarda solo su HMAC con vencimiento de 10 minutos", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const pedido = await pedirVerificacionCelular(env.appDb, owner(t));
    expect(Object.keys(pedido).sort()).toEqual(["pedidoAt", "pedidoId"]);
    expect(pedido.pedidoId).toMatch(/^[0-9a-f-]{36}$/);
    // todavía no hay código: ni hash ni vencimiento, y nada que confirmar
    expect(
      await env.q(
        "select codigo_hash, codigo_expira_at, codigo_pedido_id from alertas_negocio where negocio_id = $1",
        [t.negocioId],
      ),
    ).toEqual([{ codigo_hash: null, codigo_expira_at: null, codigo_pedido_id: pedido.pedidoId }]);
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), "123456"))).toBe("sin_codigo");

    const gen = await generarVerificacionCelular(
      env.workerDb,
      { negocioId: t.negocioId, pedidoId: pedido.pedidoId },
      { secreto: "pimienta-pimienta-1" },
    );
    if (gen.resultado !== "ok") throw new Error("debía generar");
    expect(gen.codigo).toMatch(/^\d{6}$/);
    expect(gen.celular).toBe(CELULAR);
    expect(gen.claveEnvio).toBe(pedido.pedidoId);
    const [fila] = await env.q(
      "select codigo_hash, codigo_intentos, extract(epoch from (codigo_expira_at - now())) as ttl, a::text as todo from alertas_negocio a where negocio_id = $1",
      [t.negocioId],
    );
    expect(fila?.codigo_hash).toBe(
      createHmac("sha256", "pimienta-pimienta-1")
        .update(`${t.negocioId}:${CELULAR}:${gen.codigo}`)
        .digest("hex"),
    );
    expect(String(fila?.todo)).not.toContain(gen.codigo);
    expect(fila?.codigo_intentos).toBe(0);
    expect(Number(fila?.ttl)).toBeGreaterThan(590);
    expect(Number(fila?.ttl)).toBeLessThanOrEqual(600);
    expect(gen.expiraAt.getTime()).toBeGreaterThan(Date.now() + 590_000);
    // el estado visible no filtra nada del código
    expect(JSON.stringify(await leerAlertas(env.appDb, owner(t)))).not.toContain(gen.codigo);
    expect(JSON.stringify(await leerAlertasDelNegocio(env.workerDb, t.negocioId))).not.toContain(
      gen.codigo,
    );
  });

  it("flujo completo con un sender falso: el código llega al celular, el owner lo confirma con el secreto del servidor y queda verificado", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const antes = enviados.length;
    const codigo = await pedirYEntregar(t, { secreto: "secreto-del-servidor-1" });
    expect(enviados).toHaveLength(antes + 1);
    expect(enviados[antes]).toMatchObject({ celular: CELULAR, codigo });
    // otro secreto (otro servidor / el owner adivinando): no verifica
    expect(
      await codigoDeError(
        confirmarCelular(env.appDb, owner(t), codigo, { secreto: "otro-secreto-xxxxxxx" }),
      ),
    ).toBe("codigo_incorrecto");
    await expect(
      confirmarCelular(env.appDb, owner(t), codigo, { secreto: "secreto-del-servidor-1" }),
    ).resolves.toMatchObject({ celularVerificadoAt: expect.any(Date) });
    expect((await leerAlertas(env.appDb, owner(t))).celularVerificado).toBe(true);
    // el envío quedó reclamado una sola vez por pedido
    expect(
      await notificacionEnviada(env.workerDb, {
        negocioId: t.negocioId,
        tipo: "verificacion",
        clave: enviados[antes]?.claveEnvio ?? "",
      }),
    ).toBe(true);
  });

  it("el owner no puede elegir ni leer el hash: sin grants sobre las columnas, pedir() no recibe argumentos y confirmar(h) sin hash guardado no verifica", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const raw = env.asApp(t.negocioId, t.owner);
    const hashElegido = createHmac("sha256", "").update("x").digest("hex");
    // no puede escribir las columnas del código ni la verificación
    expect(
      await sqlstate(
        raw(
          "update alertas_negocio set codigo_hash = $1, codigo_expira_at = now() + interval '1 hour'",
          [hashElegido],
        ),
      ),
    ).toBe("42501");
    for (const sentencia of [
      "update alertas_negocio set celular_verificado_at = now()",
      "update alertas_negocio set codigo_pedido_id = gen_random_uuid()",
      "update alertas_negocio set codigo_pedidos = 0",
    ]) {
      expect(await sqlstate(raw(sentencia))).toBe("42501");
    }
    // ni leerlas
    for (const columna of [
      "codigo_hash",
      "codigo_expira_at",
      "codigo_intentos",
      "codigo_pedido_id",
      "codigo_pedidos",
      "codigo_pedidos_desde",
    ]) {
      expect(await sqlstate(raw(`select ${columna} from alertas_negocio`))).toBe("42501");
    }
    expect(await sqlstate(raw("select a.* from alertas_negocio a"))).toBe("42501");
    // pedir con un hash elegido por el owner ya no existe
    expect(await sqlstate(raw("select * from alertas_pedir_verificacion($1)", [hashElegido]))).toBe(
      "42883",
    );
    // pedir() (sin argumentos) registra el pedido pero no guarda ningún hash: confirmar(h) no verifica nada
    const [pedido] = await raw("select * from alertas_pedir_verificacion()");
    expect(pedido?.resultado).toBe("ok");
    const [conf] = await raw("select * from alertas_confirmar_verificacion($1)", [hashElegido]);
    expect(conf?.resultado).toBe("sin_codigo");
    expect(
      await env.q("select celular_verificado_at from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ celular_verificado_at: null }]);
  });

  it("generar es solo del worker: el owner y el staff reciben 42501; el worker no puede leer el hash ni escribir la tabla, y guarda el hash una sola vez por pedido", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const pedido = await pedirVerificacionCelular(env.appDb, owner(t));
    const args = [t.negocioId, pedido.pedidoId, CELULAR, "a".repeat(64)];
    const sentencia = "select * from alertas_generar_verificacion($1::uuid, $2::uuid, $3, $4)";
    expect(await sqlstate(env.asApp(t.negocioId, t.owner)(sentencia, args))).toBe("42501");
    expect(await sqlstate(env.asApp(t.negocioId, t.staff)(sentencia, args))).toBe("42501");
    expect(await sqlstate(env.asWorker("select codigo_hash from alertas_negocio"))).toBe("42501");
    expect(
      await sqlstate(env.asWorker("update alertas_negocio set codigo_hash = $1", ["a".repeat(64)])),
    ).toBe("42501");
    // hash con formato inválido: rechazado
    expect(
      await sqlstate(env.asWorker(sentencia, [t.negocioId, pedido.pedidoId, CELULAR, "xyz"])),
    ).toBe("23514");
    const [r1] = await env.asWorker(sentencia, args);
    expect(r1?.resultado).toBe("ok");
    const [r2] = await env.asWorker(sentencia, args);
    expect(r2?.resultado).toBe("ya_generado");
  });

  it("denegaciones del owner con SQL propio: no borra la fila, no pasa a turnia_worker (SET ROLE) y no ejecuta generar", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const raw = env.asApp(t.negocioId, t.owner);
    expect(
      await sqlstate(raw("update alertas_negocio set codigo_hash = $1", ["a".repeat(64)])),
    ).toBe("42501");
    expect(await sqlstate(raw("update alertas_negocio set celular_verificado_at = now()"))).toBe(
      "42501",
    );
    expect(await sqlstate(raw("delete from alertas_negocio"))).toBe("42501");
    expect(await sqlstate(raw("set local role turnia_worker"))).toBe("42501");
    expect(
      await sqlstate(
        raw("select * from alertas_generar_verificacion($1::uuid, $2::uuid, $3, $4)", [
          t.negocioId,
          randomUUID(),
          CELULAR,
          "a".repeat(64),
        ]),
      ),
    ).toBe("42501");
    expect(
      await env.q(
        "select celular_dueno, celular_verificado_at, codigo_hash from alertas_negocio where negocio_id = $1",
        [t.negocioId],
      ),
    ).toEqual([{ celular_dueno: CELULAR, celular_verificado_at: null, codigo_hash: null }]);
  });

  it("12 pedidos simultáneos del owner: solo uno se registra, los demás son demasiado_pronto", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const resultados = await Promise.all(
      Array.from({ length: 12 }, () =>
        pedirVerificacionCelular(env.appDb, owner(t)).then(
          () => "ok",
          (e: unknown) => (e instanceof AlertasError ? e.codigo : `otro:${String(e)}`),
        ),
      ),
    );
    expect(resultados.filter((r) => r === "ok")).toHaveLength(1);
    expect(resultados.filter((r) => r === "demasiado_pronto")).toHaveLength(11);
    expect(
      await env.q("select codigo_pedidos as n from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 1 }]);
  });

  it("generar solo vale para el pedido vigente: otro pedido, celular cambiado o pedido de más de 10 minutos son no_vigente; un reintento no genera otro código", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const generar = (pedidoId: string) =>
      generarVerificacionCelular(env.workerDb, { negocioId: t.negocioId, pedidoId });
    const pasarEspera = (intervalo = "61 seconds") =>
      env.q(
        `update alertas_negocio set codigo_pedido_at = now() - interval '${intervalo}' where negocio_id = $1`,
        [t.negocioId],
      );
    expect(await generar(randomUUID())).toEqual({ resultado: "no_vigente" });
    const viejo = await pedirVerificacionCelular(env.appDb, owner(t));
    await pasarEspera();
    const nuevo = await pedirVerificacionCelular(env.appDb, owner(t));
    expect(await generar(viejo.pedidoId)).toEqual({ resultado: "no_vigente" });
    // un pedido de hace más de 10 minutos ya no rige
    await pasarEspera("11 minutes");
    expect(await generar(nuevo.pedidoId)).toEqual({ resultado: "no_vigente" });
    await pasarEspera();
    const tercero = await pedirVerificacionCelular(env.appDb, owner(t));
    // cambiar el celular antes de que el worker genere: el pedido deja de regir
    await guardarAlertas(env.appDb, owner(t), { celular: "+5491166660000" });
    expect(await generar(tercero.pedidoId)).toEqual({ resultado: "no_vigente" });
    expect(
      await env.q("select codigo_hash from alertas_negocio where negocio_id = $1", [t.negocioId]),
    ).toEqual([{ codigo_hash: null }]);
    await pasarEspera();
    const cuarto = await pedirVerificacionCelular(env.appDb, owner(t));
    expect((await generar(cuarto.pedidoId)).resultado).toBe("ok");
    expect(await generar(cuarto.pedidoId)).toEqual({ resultado: "ya_generado" });
  });

  it("tope diario: 5 pedidos por negocio en 24 h; cambiar el celular no lo reinicia; pasadas 24 h se libera", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const pasarEspera = () =>
      env.q(
        "update alertas_negocio set codigo_pedido_at = now() - interval '61 seconds' where negocio_id = $1",
        [t.negocioId],
      );
    for (let i = 0; i < VERIFICACION_PEDIDOS_DIARIOS_MAXIMO; i++) {
      await pasarEspera();
      await pedirVerificacionCelular(env.appDb, owner(t));
    }
    await pasarEspera();
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, owner(t)))).toBe(
      "limite_diario",
    );
    // cambiar de número no esquiva el tope
    await guardarAlertas(env.appDb, owner(t), { celular: "+5491166660000" });
    await pasarEspera();
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, owner(t)))).toBe(
      "limite_diario",
    );
    expect(
      await env.q("select codigo_pedidos as n from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 5 }]);
    // otro negocio tiene su propio tope
    const otro = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(otro), { celular: CELULAR });
    await expect(pedirVerificacionCelular(env.appDb, owner(otro))).resolves.toBeDefined();
    // 24 h después (reloj de la base) vuelve a pedir
    await env.q(
      "update alertas_negocio set codigo_pedidos_desde = now() - interval '24 hours 1 second' where negocio_id = $1",
      [t.negocioId],
    );
    await expect(pedirVerificacionCelular(env.appDb, owner(t))).resolves.toBeDefined();
    expect(
      await env.q("select codigo_pedidos as n from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 1 }]);
  });

  it("el secreto de desarrollo solo rige con NODE_ENV development o test; cualquier otro valor (o sin definir) exige ALERTAS_CODIGO_SECRET de 16+ y falla cerrado", () => {
    const largo = "x".repeat(16);
    for (const nodeEnv of ["development", "test"]) {
      expect(resolverSecretoCodigo(undefined, { NODE_ENV: nodeEnv }).length).toBeGreaterThan(16);
      expect(
        resolverSecretoCodigo(undefined, { NODE_ENV: nodeEnv, ALERTAS_CODIGO_SECRET: largo }),
      ).toBe(largo);
    }
    for (const nodeEnv of [
      undefined,
      "",
      "production",
      "staging",
      "prod",
      "Development",
      "preview",
    ]) {
      const env = nodeEnv === undefined ? {} : { NODE_ENV: nodeEnv };
      expect(() => resolverSecretoCodigo(undefined, env)).toThrow(/obligatorio/);
      expect(() => resolverSecretoCodigo({ secreto: "corto" }, env)).toThrow(/obligatorio/);
      expect(() =>
        resolverSecretoCodigo(undefined, { ...env, ALERTAS_CODIGO_SECRET: "corto" }),
      ).toThrow(AlertasError);
      expect(resolverSecretoCodigo(undefined, { ...env, ALERTAS_CODIGO_SECRET: largo })).toBe(
        largo,
      );
      expect(resolverSecretoCodigo({ secreto: largo }, env)).toBe(largo);
    }
  });

  it("el secreto es obligatorio en producción (falla cerrado, sin tocar la base) y en desarrollo usa uno fijo", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALERTAS_CODIGO_SECRET", "");
    expect(() => resolverSecretoCodigo()).toThrow(AlertasError);
    expect(() => resolverSecretoCodigo({ secreto: "corto" })).toThrow(/obligatorio/);
    expect(() => hashDeCodigoVerificacion(t.negocioId, CELULAR, "123456")).toThrow(/obligatorio/);
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, owner(t)))).toBe(
      "secreto_faltante",
    );
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), "123456"))).toBe(
      "secreto_faltante",
    );
    expect(
      await codigoDeError(
        generarVerificacionCelular(env.workerDb, {
          negocioId: t.negocioId,
          pedidoId: randomUUID(),
        }),
      ),
    ).toBe("secreto_faltante");
    // no gastó el tope diario ni dejó un pedido
    expect(
      await env.q(
        "select codigo_pedidos as n, codigo_pedido_id from alertas_negocio where negocio_id = $1",
        [t.negocioId],
      ),
    ).toEqual([{ n: 0, codigo_pedido_id: null }]);
    // con el secreto de la variable de entorno sí
    vi.stubEnv("ALERTAS_CODIGO_SECRET", "x".repeat(32));
    expect(resolverSecretoCodigo()).toBe("x".repeat(32));
    await expect(pedirVerificacionCelular(env.appDb, owner(t))).resolves.toBeDefined();
    // fuera de producción hay un secreto de desarrollo fijo (y la variable manda si existe)
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("ALERTAS_CODIGO_SECRET", "");
    const dev = resolverSecretoCodigo();
    expect(dev.length).toBeGreaterThan(16);
    expect(resolverSecretoCodigo()).toBe(dev);
    vi.stubEnv("ALERTAS_CODIGO_SECRET", "otro-secreto-de-prueba");
    expect(resolverSecretoCodigo()).toBe("otro-secreto-de-prueba");
  });

  it("solo el owner pide; sin celular, sin tocar; ya verificado; y no se pide dos veces seguidas (60 s)", async () => {
    const t = await env.crearTenant();
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, owner(t)))).toBe("sin_celular");
    await guardarAlertas(env.appDb, owner(t), { senaRecibida: true });
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, owner(t)))).toBe("sin_celular");
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, staff(t)))).toBe("solo_owner");
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, staff(t)))).toBe("solo_owner");
    const c = await pedirYEntregar(t);
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, owner(t)))).toBe(
      "demasiado_pronto",
    );
    // el pedido rechazado no cambió el código vigente
    await expect(confirmarCelular(env.appDb, owner(t), c)).resolves.toMatchObject({
      celularVerificadoAt: expect.any(Date),
    });
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, owner(t)))).toBe(
      "ya_verificado",
    );
  });

  it("confirmar con el código correcto verifica y limpia el código; el staff no puede; el código no se reusa", async () => {
    const t = await env.crearTenant();
    const c = await conCodigo(t);
    expect(await codigoDeError(confirmarCelular(env.appDb, staff(t), c))).toBe("solo_owner");
    const ok = await confirmarCelular(env.appDb, owner(t), c);
    expect(ok.celularVerificadoAt).toBeInstanceOf(Date);
    const [fila] = await env.q(
      "select celular_verificado_at, codigo_hash, codigo_expira_at, codigo_intentos from alertas_negocio where negocio_id = $1",
      [t.negocioId],
    );
    expect(fila?.celular_verificado_at).toBeInstanceOf(Date);
    expect(fila).toMatchObject({ codigo_hash: null, codigo_expira_at: null, codigo_intentos: 0 });
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), c))).toBe("sin_codigo");
    const leida = await leerAlertas(env.appDb, owner(t));
    expect(leida).toMatchObject({ celular: CELULAR, celularVerificado: true });
    expect((await leerAlertas(env.appDb, staff(t))).celularVerificado).toBe(true);
    // el worker ve el celular verificado
    const w = await leerAlertasDelNegocio(env.workerDb, t.negocioId);
    expect(w).toMatchObject({
      celular: CELULAR,
      celularVerificado: true,
      zonaHoraria: ZONA_HORARIA_POR_DEFECTO,
    });
  });

  it("código incorrecto: cuenta el intento (y queda guardado), informa los restantes y no verifica", async () => {
    const t = await env.crearTenant();
    const c = await conCodigo(t);
    const e = await confirmarCelular(env.appDb, owner(t), codigoMalo(c)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AlertasError);
    expect(e).toMatchObject({
      codigo: "codigo_incorrecto",
      intentosRestantes: VERIFICACION_INTENTOS_MAXIMO - 1,
    });
    expect(
      await env.q(
        "select codigo_intentos as n, celular_verificado_at from alertas_negocio where negocio_id = $1",
        [t.negocioId],
      ),
    ).toEqual([{ n: 1, celular_verificado_at: null }]);
    // el correcto sigue sirviendo mientras queden intentos
    await expect(confirmarCelular(env.appDb, owner(t), c)).resolves.toBeDefined();
  });

  it("máximo de intentos: tras 5 fallidos ni el código correcto sirve; un pedido nuevo (pasada la espera) reinicia el conteo", async () => {
    const t = await env.crearTenant();
    const c = await conCodigo(t);
    for (let i = 1; i <= VERIFICACION_INTENTOS_MAXIMO; i++) {
      expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), codigoMalo(c)))).toBe(
        "codigo_incorrecto",
      );
    }
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), c))).toBe("intentos_agotados");
    expect(
      await env.q("select codigo_intentos as n from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 5 }]);
    // pedir de nuevo antes de la espera: rechazado y sigue agotado
    expect(await codigoDeError(pedirVerificacionCelular(env.appDb, owner(t)))).toBe(
      "demasiado_pronto",
    );
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), c))).toBe("intentos_agotados");
    // pasada la espera
    await env.q(
      "update alertas_negocio set codigo_pedido_at = now() - interval '61 seconds' where negocio_id = $1",
      [t.negocioId],
    );
    const nuevo = await pedirYEntregar(t);
    expect(
      await env.q("select codigo_intentos as n from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 0 }]);
    await expect(confirmarCelular(env.appDb, owner(t), nuevo)).resolves.toBeDefined();
  });

  it("intentos en paralelo: ninguna carrera pasa del tope (5 incorrectos exactos, el resto agotado) y después ni el bueno sirve", async () => {
    const t = await env.crearTenant();
    const c = await conCodigo(t);
    const malo = codigoMalo(c);
    const resultados = await Promise.all(
      Array.from({ length: 12 }, () => codigoDeError(confirmarCelular(env.appDb, owner(t), malo))),
    );
    expect(resultados.filter((r) => r === "codigo_incorrecto")).toHaveLength(5);
    expect(resultados.filter((r) => r === "intentos_agotados")).toHaveLength(7);
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), c))).toBe("intentos_agotados");
  });

  it("el código vence a los 10 minutos (reloj de la base): vencido, ni el correcto sirve", async () => {
    const t = await env.crearTenant();
    const c = await conCodigo(t);
    await env.q(
      "update alertas_negocio set codigo_expira_at = now() - interval '1 second' where negocio_id = $1",
      [t.negocioId],
    );
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), c))).toBe("codigo_expirado");
    // justo antes de vencer todavía sirve
    await env.q(
      "update alertas_negocio set codigo_expira_at = now() + interval '5 seconds' where negocio_id = $1",
      [t.negocioId],
    );
    await expect(confirmarCelular(env.appDb, owner(t), c)).resolves.toBeDefined();
  });

  it("cambiar el celular reinicia la verificación y el código en curso; guardar el mismo número no", async () => {
    const t = await env.crearTenant();
    const c = await conCodigo(t);
    await confirmarCelular(env.appDb, owner(t), c);
    expect(
      (await guardarAlertas(env.appDb, owner(t), { celular: CELULAR, senaRecibida: false }))
        .celularVerificado,
    ).toBe(true);
    const cambiado = await guardarAlertas(env.appDb, owner(t), { celular: "+5491166660000" });
    expect(cambiado).toMatchObject({
      celular: "+5491166660000",
      celularVerificado: false,
      celularVerificadoAt: null,
    });
    expect((await leerAlertas(env.appDb, staff(t))).celularVerificado).toBe(false);
    // un código pedido para el número viejo no verifica el nuevo
    await env.q("update alertas_negocio set codigo_pedido_at = null where negocio_id = $1", [
      t.negocioId,
    ]);
    const viejo = await pedirYEntregar(t);
    await guardarAlertas(env.appDb, owner(t), { celular: "+5491177770000" });
    expect(
      await env.q(
        "select codigo_hash, codigo_expira_at, codigo_intentos from alertas_negocio where negocio_id = $1",
        [t.negocioId],
      ),
    ).toEqual([{ codigo_hash: null, codigo_expira_at: null, codigo_intentos: 0 }]);
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), viejo))).toBe("sin_codigo");
    // quitar el celular también limpia
    await guardarAlertas(env.appDb, owner(t), { celular: null });
    expect(
      await env.q(
        "select celular_dueno, celular_verificado_at from alertas_negocio where negocio_id = $1",
        [t.negocioId],
      ),
    ).toEqual([{ celular_dueno: null, celular_verificado_at: null }]);
  });

  it("el hash está atado al negocio, al celular y al secreto: un código de otro negocio o con otro secreto no verifica", async () => {
    const t = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR });
    const c = await pedirYEntregar(t, { secreto: "uno" });
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), c, { secreto: "otro" }))).toBe(
      "codigo_incorrecto",
    );
    await expect(
      confirmarCelular(env.appDb, owner(t), c, { secreto: "uno" }),
    ).resolves.toBeDefined();
  });

  it("formato inválido: no gasta intentos", async () => {
    const t = await env.crearTenant();
    await conCodigo(t);
    for (const mal of ["", "12345", "1234567", "abcdef", "12 456"]) {
      expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), mal))).toBe(
        "datos_invalidos",
      );
    }
    expect(
      await env.q("select codigo_intentos as n from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 0 }]);
  });

  it("sin pedir un código no hay nada que confirmar; aislamiento entre negocios", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    expect(await codigoDeError(confirmarCelular(env.appDb, owner(t), "123456"))).toBe("sin_codigo");
    const c = await conCodigo(t);
    // el owner de otro negocio no puede confirmar el del primero
    expect(
      await codigoDeError(
        confirmarCelular(env.appDb, { usuarioId: otro.owner, negocioId: t.negocioId }, c),
      ),
    ).toBe("solo_owner");
    expect(
      await env.q("select celular_verificado_at from alertas_negocio where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ celular_verificado_at: null }]);
  });

  it("comparar_constante: iguales, distintas, largos distintos y nulos", async () => {
    const r =
      await env.q(`select comparar_constante('abc', 'abc') as igual, comparar_constante('abc', 'abd') as dist,
      comparar_constante('abc', 'abcd') as largo, comparar_constante('', '') as vacio, comparar_constante(null, 'a') as nulo`);
    expect(r[0]).toEqual({ igual: true, dist: false, largo: false, vacio: true, nulo: false });
  });
});

describe("notificacion_enviada: una sola vez", () => {
  const ahora = new Date("2030-03-04T12:00:00Z");

  it("la primera reclamada gana; repetir la misma clave no; otra clave u otro tipo sí", async () => {
    const t = await env.crearTenant();
    const clave = randomUUID();
    const base = { negocioId: t.negocioId, tipo: "recordatorio" as const, clave, ahora };
    expect(await notificacionEnviada(env.workerDb, base)).toBe(false);
    expect(await reclamarNotificacion(env.workerDb, base)).toEqual({ nuevo: true });
    expect(await reclamarNotificacion(env.workerDb, base)).toEqual({ nuevo: false });
    expect(await notificacionEnviada(env.workerDb, base)).toBe(true);
    expect(await reclamarNotificacion(env.workerDb, { ...base, tipo: "resumen_diario" })).toEqual({
      nuevo: true,
    });
    expect(await reclamarNotificacion(env.workerDb, { ...base, clave: randomUUID() })).toEqual({
      nuevo: true,
    });
    // la fecha queda como la dio quien llama y la primera no se pisa
    const [fila] = await env.q(
      "select enviado_at from notificacion_enviada where negocio_id = $1 and tipo = 'recordatorio' and clave = $2",
      [t.negocioId, clave],
    );
    expect(fila?.enviado_at).toEqual(ahora);
  });

  it("la clave es por negocio: la misma clave en otro negocio es nueva", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const clave = "2030-03-04";
    expect(
      await reclamarNotificacion(env.workerDb, {
        negocioId: a.negocioId,
        tipo: "resumen_diario",
        clave,
        ahora,
      }),
    ).toEqual({ nuevo: true });
    expect(
      await reclamarNotificacion(env.workerDb, {
        negocioId: b.negocioId,
        tipo: "resumen_diario",
        clave,
        ahora,
      }),
    ).toEqual({ nuevo: true });
  });

  it("20 reclamos simultáneos de la misma clave: exactamente uno es nuevo y queda una sola fila", async () => {
    const t = await env.crearTenant();
    const input = {
      negocioId: t.negocioId,
      tipo: "sena_recibida" as const,
      clave: randomUUID(),
      ahora,
    };
    const r = await Promise.all(
      Array.from({ length: 20 }, () => reclamarNotificacion(env.workerDb, input)),
    );
    expect(r.filter((x) => x.nuevo)).toHaveLength(1);
    expect(
      await env.q("select count(*)::int as n from notificacion_enviada where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 1 }]);
  });

  it("valida tipo, clave y negocio sin escribir", async () => {
    const t = await env.crearTenant();
    const base = { negocioId: t.negocioId, tipo: "recordatorio" as const, clave: "x", ahora };
    for (const malo of [
      { ...base, tipo: "otro" as never },
      { ...base, clave: "" },
      { ...base, clave: "x".repeat(201) },
      { ...base, ahora: new Date("nope") },
    ]) {
      expect(await codigoDeError(reclamarNotificacion(env.workerDb, malo))).toBe("datos_invalidos");
    }
    await expect(
      reclamarNotificacion(env.workerDb, { ...base, negocioId: "no-uuid" }),
    ).rejects.toThrow(/UUID/);
    expect(
      await env.q("select count(*)::int as n from notificacion_enviada where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 0 }]);
    // la base también rechaza un tipo inválido
    expect(
      await constraintDe(
        env.asWorker(
          "insert into notificacion_enviada (negocio_id, tipo, clave) values ($1, 'spam', 'x')",
          [t.negocioId],
        ),
      ),
    ).toBe("notificacion_enviada_tipo_check");
  });

  it("negocio inexistente: la FK lo rechaza como error de dominio", async () => {
    expect(
      await codigoDeError(
        reclamarNotificacion(env.workerDb, {
          negocioId: randomUUID(),
          tipo: "recordatorio",
          clave: "x",
          ahora,
        }),
      ),
    ).toBe("error_base");
  });

  it("matriz: solo el worker escribe (y solo inserta); los miembros leen lo suyo y otro negocio nada", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    await reclamarNotificacion(env.workerDb, {
      negocioId: t.negocioId,
      tipo: "recordatorio",
      clave: "k1",
      ahora,
    });
    await reclamarNotificacion(env.workerDb, {
      negocioId: otro.negocioId,
      tipo: "recordatorio",
      clave: "k2",
      ahora,
    });
    for (const u of [t.owner, t.staff]) {
      expect(await env.asApp(t.negocioId, u)("select clave from notificacion_enviada")).toEqual([
        { clave: "k1" },
      ]);
    }
    expect(
      await env.asApp(t.negocioId, otro.owner)("select clave from notificacion_enviada"),
    ).toEqual([]);
    for (const u of [t.owner, t.staff]) {
      const a = env.asApp(t.negocioId, u);
      expect(
        await sqlstate(
          a(
            "insert into notificacion_enviada (negocio_id, tipo, clave) values ($1, 'recordatorio', 'x')",
            [t.negocioId],
          ),
        ),
      ).toBe("42501");
      expect(await sqlstate(a("update notificacion_enviada set clave = 'y'"))).toBe("42501");
      expect(await sqlstate(a("delete from notificacion_enviada"))).toBe("42501");
    }
    expect(await sqlstate(env.asWorker("update notificacion_enviada set clave = 'y'"))).toBe(
      "42501",
    );
    expect(await sqlstate(env.asWorker("delete from notificacion_enviada"))).toBe("42501");
    expect(
      await sqlstate(
        env.asWorker(
          "insert into notificacion_enviada (negocio_id, tipo, clave, id) values ($1, 'recordatorio', 'z', gen_random_uuid())",
          [t.negocioId],
        ),
      ),
    ).toBe("42501");
  });
});

describe("confirmación del recordatorio (S8)", () => {
  const ahora = new Date("2030-03-04T12:00:00Z");

  it("confirma un turno reservado del cliente; repetir es idempotente; los miembros lo ven", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    const turnoId = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-03-05T13:00:00Z"),
      clienteId: c.clienteId,
    });
    expect(
      await registrarConfirmacionRecordatorio(env.workerDb, {
        turnoId,
        clienteId: c.clienteId,
        ahora,
      }),
    ).toEqual({ resultado: "confirmado" });
    expect(
      await registrarConfirmacionRecordatorio(env.workerDb, {
        turnoId,
        clienteId: c.clienteId,
        ahora: new Date(ahora.getTime() + 1000),
      }),
    ).toEqual({ resultado: "ya_confirmado" });
    const filas = await env.asApp(
      t.negocioId,
      t.staff,
    )("select turno_id, confirmado_at from confirmacion_turno");
    expect(filas).toHaveLength(1);
    expect(filas[0]?.confirmado_at).toEqual(ahora);
    // el turno sigue reservado: confirmar no cambia su estado
    expect(await env.q("select estado from turno where id = $1", [turnoId])).toEqual([
      { estado: "reservado" },
    ]);
  });

  it("no confirma turnos que no son del cliente, no existen o no están reservados", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    const otroCliente = await sembrarCliente(env, t);
    const base = new Date("2030-03-05T13:00:00Z").getTime();
    const ajeno = await sembrarTurno(env, agenda, {
      inicio: new Date(base),
      clienteId: otroCliente.clienteId,
    });
    const cancelado = await sembrarTurno(env, agenda, {
      inicio: new Date(base + 3_600_000),
      clienteId: c.clienteId,
      estado: "cancelado",
    });
    const pendiente = await sembrarTurno(env, agenda, {
      inicio: new Date(base + 7_200_000),
      clienteId: c.clienteId,
      estado: "pendiente_sena",
    });
    const completado = await sembrarTurno(env, agenda, {
      inicio: new Date(base + 10_800_000),
      clienteId: c.clienteId,
      estado: "completado",
    });
    const sinCliente = await sembrarTurno(env, agenda, { inicio: new Date(base + 14_400_000) });
    expect(
      await registrarConfirmacionRecordatorio(env.workerDb, {
        turnoId: ajeno,
        clienteId: c.clienteId,
        ahora,
      }),
    ).toEqual({ resultado: "turno_no_encontrado" });
    expect(
      await registrarConfirmacionRecordatorio(env.workerDb, {
        turnoId: sinCliente,
        clienteId: c.clienteId,
        ahora,
      }),
    ).toEqual({ resultado: "turno_no_encontrado" });
    expect(
      await registrarConfirmacionRecordatorio(env.workerDb, {
        turnoId: randomUUID(),
        clienteId: c.clienteId,
        ahora,
      }),
    ).toEqual({ resultado: "turno_no_encontrado" });
    for (const turnoId of [cancelado, pendiente, completado]) {
      expect(
        await registrarConfirmacionRecordatorio(env.workerDb, {
          turnoId,
          clienteId: c.clienteId,
          ahora,
        }),
      ).toEqual({ resultado: "turno_no_reservado" });
    }
    expect(
      await env.q("select count(*)::int as n from confirmacion_turno where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ n: 0 }]);
  });

  it("no confirma un turno que ya empezó (ahora >= inicio); no deja fila", async () => {
    const t = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const c = await sembrarCliente(env, t);
    const inicio = new Date("2030-03-05T13:00:00Z");
    const turnoId = await sembrarTurno(env, agenda, { inicio, clienteId: c.clienteId });
    for (const ahoraTarde of [inicio, new Date(inicio.getTime() + 60_000)]) {
      expect(
        await registrarConfirmacionRecordatorio(env.workerDb, {
          turnoId,
          clienteId: c.clienteId,
          ahora: ahoraTarde,
        }),
      ).toEqual({ resultado: "turno_ya_empezo" });
    }
    expect(
      await env.q("select count(*)::int as n from confirmacion_turno where turno_id = $1", [
        turnoId,
      ]),
    ).toEqual([{ n: 0 }]);
    // un instante antes del inicio todavía confirma
    expect(
      await registrarConfirmacionRecordatorio(env.workerDb, {
        turnoId,
        clienteId: c.clienteId,
        ahora: new Date(inicio.getTime() - 1),
      }),
    ).toEqual({ resultado: "confirmado" });
  });

  it("la base lo exige: insertar la confirmación de un turno no reservado es 23514; la app no inserta; otro negocio no ve", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    const agenda = await sembrarAgenda(env, t);
    const cancelado = await sembrarTurno(env, agenda, {
      inicio: new Date("2030-03-05T13:00:00Z"),
      estado: "cancelado",
    });
    expect(
      await constraintDe(
        env.asWorker("insert into confirmacion_turno (turno_id, negocio_id) values ($1, $2)", [
          cancelado,
          t.negocioId,
        ]),
      ),
    ).toBe("confirmacion_turno_reservado");
    const ok = await sembrarTurno(env, agenda, { inicio: new Date("2030-03-05T15:00:00Z") });
    // negocio distinto al del turno: el trigger lo rechaza (y la FK compuesta también)
    expect(
      await sqlstate(
        env.asWorker("insert into confirmacion_turno (turno_id, negocio_id) values ($1, $2)", [
          ok,
          otro.negocioId,
        ]),
      ),
    ).toBe("23514");
    for (const u of [t.owner, t.staff]) {
      expect(
        await sqlstate(
          env.asApp(t.negocioId, u)(
            "insert into confirmacion_turno (turno_id, negocio_id) values ($1, $2)",
            [ok, t.negocioId],
          ),
        ),
      ).toBe("42501");
    }
    await env.asWorker("insert into confirmacion_turno (turno_id, negocio_id) values ($1, $2)", [
      ok,
      t.negocioId,
    ]);
    expect(await env.asApp(otro.negocioId, otro.owner)("select 1 from confirmacion_turno")).toEqual(
      [],
    );
    expect(
      await sqlstate(env.asWorker("update confirmacion_turno set confirmado_at = now()")),
    ).toBe("42501");
    expect(await sqlstate(env.asWorker("delete from confirmacion_turno"))).toBe("42501");
  });
});

describe("lecturas del worker para los jobs", () => {
  it("leerAlertasDelNegocio: defaults si no hay fila, zona horaria y celular sin el código", async () => {
    const t = await env.crearTenant();
    expect(await leerAlertasDelNegocio(env.workerDb, t.negocioId)).toMatchObject({
      negocioId: t.negocioId,
      celular: null,
      celularVerificado: false,
      zonaHoraria: ZONA_HORARIA_POR_DEFECTO,
      preferencias: { resumenDiario: true, recordatorioHora: 10 },
    });
    await guardarAlertas(env.appDb, owner(t), { celular: CELULAR, resumenSemanal: true });
    await env.q(
      "insert into config_turnos (negocio_id, zona_horaria) values ($1, 'America/Argentina/Cordoba')",
      [t.negocioId],
    );
    const r = await leerAlertasDelNegocio(env.workerDb, t.negocioId);
    expect(r).toMatchObject({
      celular: CELULAR,
      zonaHoraria: "America/Argentina/Cordoba",
      preferencias: { resumenSemanal: true },
    });
    expect(JSON.stringify(r)).not.toMatch(/codigo|hash/i);
    expect(await leerAlertasDelNegocio(env.workerDb, randomUUID())).toBeNull();
  });

  it("listarNegociosParaResumenes: solo celulares verificados con algún resumen activo, en orden y paginado", async () => {
    const verificados: string[] = [];
    const sinVerificar = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(sinVerificar), { celular: "+5491188880000" });
    const sinResumen = await env.crearTenant();
    await guardarAlertas(env.appDb, owner(sinResumen), {
      celular: "+5491188880001",
      resumenDiario: false,
    });
    await confirmarCelular(env.appDb, owner(sinResumen), await pedirYEntregar(sinResumen));
    for (let i = 0; i < 3; i++) {
      const t = await env.crearTenant();
      await guardarAlertas(env.appDb, owner(t), {
        celular: `+549119999000${i}`,
        resumenSemanal: i === 2,
        resumenDiario: i !== 2 || false,
      });
      await confirmarCelular(env.appDb, owner(t), await pedirYEntregar(t));
      verificados.push(t.negocioId);
    }
    const todos: string[] = [];
    let despuesDe: string | undefined;
    for (let pasada = 0; pasada < 100; pasada++) {
      const pagina = await listarNegociosParaResumenes(env.workerDb, {
        limite: 2,
        ...(despuesDe ? { despuesDe } : {}),
      });
      expect(pagina.length).toBeLessThanOrEqual(2);
      if (pagina.length === 0) break;
      for (const n of pagina) {
        expect(n.celular).toMatch(/^\+/);
        expect(typeof n.zonaHoraria).toBe("string");
        todos.push(n.negocioId);
      }
      despuesDe = pagina[pagina.length - 1]?.negocioId;
    }
    expect([...todos].sort()).toEqual([...todos]);
    for (const id of verificados) expect(todos).toContain(id);
    expect(todos).not.toContain(sinVerificar.negocioId);
    expect(todos).not.toContain(sinResumen.negocioId);
  });
});
