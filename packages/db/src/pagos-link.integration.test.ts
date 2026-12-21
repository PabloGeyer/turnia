import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import {
  leerPagoParaLink,
  listarPagosSinLink,
  marcarLinkNoDisponible,
  obtenerLinkSena,
  PagoError,
  registrarLinkDePago,
  reservarConSena,
  vencerPendientes,
} from "./pagos.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

// T6 (S1, S5): el link de pago de la seña. Solo el worker lo escribe (lee los tokens); los
// miembros lo leen para mostrarlo.

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const sufijo = randomUUID().replace(/-/g, "").slice(0, 16);
const appRoleName = `turnia_lnk_app_${sufijo}`;
const workerRoleName = `turnia_lnk_worker_${sufijo}`;
const rolePassword = randomBytes(24).toString("hex");

const conBase = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};
const conCredenciales = (url: string, user: string, pass: string) => {
  const u = new URL(url);
  u.username = user;
  u.password = pass;
  return u.toString();
};

type Db = ReturnType<typeof drizzle<typeof schema>>;
let adminPool: Pool;
let adminDbPool: Pool;
let appPool: Pool;
let workerPool: Pool;
let appDb: Db;
let workerDb: Db;

const q = async (text: string, params: unknown[] = []) =>
  (await adminDbPool.query(text, params)).rows as Record<string, unknown>[];

async function rechazo(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}
async function sqlstate(promise: Promise<unknown>): Promise<string | undefined> {
  const e = (await rechazo(promise)) as { code?: string; cause?: { code?: string } } | undefined;
  return e?.cause?.code ?? e?.code;
}
async function codigoPago(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await rechazo(promise);
  expect(error).toBeInstanceOf(PagoError);
  return (error as PagoError).codigo;
}

const LUNES = "2030-01-07";
const local = (fecha: string, hora: string) => new Date(`${fecha}T${hora}:00-03:00`);
const AHORA = local("2030-01-06", "12:00");
const min = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const CLIENTE = { nombre: "Cecilia Fernández", telefono: "+54 9 11 5555-0000" };
let pref = "";
beforeEach(() => {
  pref = `pref-${randomUUID()}`;
});
const LINK = "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=123-abc";

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
  profesional: string;
  corte: string;
}

async function crearTenant(nombre = "Peluquería Sol"): Promise<Tenant> {
  const owner = randomUUID();
  const staff = randomUUID();
  const negocioId = randomUUID();
  const profesional = randomUUID();
  const corte = randomUUID();
  await q("insert into usuario (id, email) values ($1, $2), ($3, $4)", [
    owner,
    `o-${owner}@turnia.test`,
    staff,
    `s-${staff}@turnia.test`,
  ]);
  await q("insert into negocio (id, nombre, rubro) values ($1, $2, 'peluquería')", [
    negocioId,
    nombre,
  ]);
  await q(
    "insert into membresia (usuario_id, negocio_id, rol) values ($1, $3, 'owner'), ($2, $3, 'staff')",
    [owner, staff, negocioId],
  );
  await q(
    `insert into config_turnos (negocio_id, sena_tipo, sena_valor, sena_reembolsable_hasta_horas)
     values ($1, 'fija', 3000, 24)`,
    [negocioId],
  );
  await q("insert into profesional (id, negocio_id, nombre) values ($1, $2, 'Ana')", [
    profesional,
    negocioId,
  ]);
  await q(
    `insert into servicio (id, negocio_id, nombre, duracion_min, precio, margen_min, sena_tipo, sena_valor)
     values ($1, $2, 'Corte de pelo', 30, 7000, 0, 'heredar', null)`,
    [corte, negocioId],
  );
  await q(
    "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
    [negocioId, profesional, corte],
  );
  for (const dia of [1, 2, 3, 4, 5]) {
    await q(
      "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '10:00', '20:00')",
      [negocioId, dia],
    );
  }
  return { negocioId, owner, staff, profesional, corte };
}

const asStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });
const asOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });

async function reservar(t: Tenant, hora = "10:00") {
  const { turno, pago } = await reservarConSena(appDb, asStaff(t), {
    servicioId: t.corte,
    profesionalId: t.profesional,
    inicio: local(LUNES, hora),
    cliente: CLIENTE,
    ahora: AHORA,
  });
  if (!pago) throw new Error("se esperaba un pago");
  return { turno, pago };
}
const pagoDe = async (id: string) =>
  (await q("select * from pago where id = $1", [id]))[0] as Record<string, unknown>;

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
  const dbUrl = conBase(adminUrl, testDbName);
  adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  await migrate(drizzle(adminDbPool, { schema }), { migrationsFolder });
  for (const [rol, grupo] of [
    [appRoleName, "turnia_app"],
    [workerRoleName, "turnia_worker"],
  ] as const) {
    await adminDbPool.query(`create role "${rol}" login password '${rolePassword}' nosuperuser`);
    await adminDbPool.query(`grant ${grupo} to "${rol}"`);
  }
  appPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, appRoleName, rolePassword), max: 6 }),
  );
  workerPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, workerRoleName, rolePassword), max: 6 }),
  );
  appDb = drizzle(appPool, { schema });
  workerDb = drizzle(workerPool, { schema });
}, 30_000);

afterAll(async () => {
  await appPool.end();
  await workerPool.end();
  await adminDbPool.query(`revoke turnia_app from "${appRoleName}"`);
  await adminDbPool.query(`revoke turnia_worker from "${workerRoleName}"`);
  await adminDbPool.query(`drop role "${appRoleName}"`);
  await adminDbPool.query(`drop role "${workerRoleName}"`);
  await adminDbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

describe("registrarLinkDePago (worker): preferencia + link del pago (S1, S5)", () => {
  it("guarda preferencia_id y link del pago pendiente; repetir lo mismo no cambia nada", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);

    const r = await registrarLinkDePago(workerDb, {
      pagoId: pago.id,
      preferenciaId: pref,
      link: LINK,
      ahora: min(AHORA, 1),
    });
    expect(r).toMatchObject({ id: pago.id, preferenciaId: pref, linkPago: LINK });

    const otra = await registrarLinkDePago(workerDb, {
      pagoId: pago.id,
      preferenciaId: pref,
      link: LINK,
      ahora: min(AHORA, 2),
    });
    expect(otra.linkPago).toBe(LINK);
    expect(await pagoDe(pago.id)).toMatchObject({
      preferencia_id: pref,
      link_pago: LINK,
      link_error: null,
      estado: "pendiente",
    });
  });

  it("otra preferencia sobre el mismo pago es preferencia_ya_registrada y no cambia nada", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    await registrarLinkDePago(workerDb, {
      pagoId: pago.id,
      preferenciaId: pref,
      link: LINK,
      ahora: AHORA,
    });
    expect(
      await codigoPago(
        registrarLinkDePago(workerDb, {
          pagoId: pago.id,
          preferenciaId: `${pref}-b`,
          link: "https://otro.example/pagar",
          ahora: AHORA,
        }),
      ),
    ).toBe("preferencia_ya_registrada");
    expect(await pagoDe(pago.id)).toMatchObject({ preferencia_id: pref, link_pago: LINK });
  });

  it("un pago que ya no está pendiente (turno vencido) no admite link", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    await vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 100 });
    expect(
      await codigoPago(
        registrarLinkDePago(workerDb, {
          pagoId: pago.id,
          preferenciaId: pref,
          link: LINK,
          ahora: min(AHORA, 32),
        }),
      ),
    ).toBe("pago_no_pendiente");
    expect(await pagoDe(pago.id)).toMatchObject({ preferencia_id: null, link_pago: null });
  });

  it("valida la entrada: link https acotado, ids seguros, pago existente", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    const base = { pagoId: pago.id, preferenciaId: pref, ahora: AHORA };
    for (const link of [
      "http://www.mercadopago.com.ar/x",
      "javascript:alert(1)",
      "https://usuario:clave@mp.example/x",
      "no es una url",
      `https://mp.example/${"a".repeat(2100)}`,
      "",
    ]) {
      expect(await codigoPago(registrarLinkDePago(workerDb, { ...base, link }))).toBe(
        "datos_invalidos",
      );
    }
    expect(
      await codigoPago(
        registrarLinkDePago(workerDb, { ...base, link: LINK, preferenciaId: "a b" }),
      ),
    ).toBe("datos_invalidos");
    expect(
      await codigoPago(
        registrarLinkDePago(workerDb, { ...base, link: LINK, pagoId: randomUUID() }),
      ),
    ).toBe("pago_no_encontrado");
    expect(await pagoDe(pago.id)).toMatchObject({ preferencia_id: null, link_pago: null });
  });

  it("dos registros simultáneos del mismo link: ambos terminan bien y queda uno solo", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    const intento = () =>
      registrarLinkDePago(workerDb, {
        pagoId: pago.id,
        preferenciaId: pref,
        link: LINK,
        ahora: AHORA,
      });
    const r = await Promise.all([intento(), intento(), intento()]);
    expect(r.map((p) => p.linkPago)).toEqual([LINK, LINK, LINK]);
  });
});

describe("marcarLinkNoDisponible + obtenerLinkSena (S1, S5)", () => {
  it("sin Mercado Pago conectado el pago queda marcado y el miembro lo ve; el turno sigue su vencimiento normal", async () => {
    const t = await crearTenant();
    const { turno, pago } = await reservar(t);

    const antes = await obtenerLinkSena(appDb, asStaff(t), turno.id);
    expect(antes).toEqual({ estado: "pendiente", link: null, linkError: null });

    await marcarLinkNoDisponible(workerDb, {
      pagoId: pago.id,
      codigo: "mp_no_conectado",
      ahora: min(AHORA, 1),
    });
    expect(await obtenerLinkSena(appDb, asStaff(t), turno.id)).toEqual({
      estado: "pendiente",
      link: null,
      linkError: "mp_no_conectado",
    });

    // El turno sigue pendiente_sena hasta su plazo y luego vence igual.
    expect((await q("select estado from turno where id = $1", [turno.id]))[0]).toMatchObject({
      estado: "pendiente_sena",
    });
    await vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 100 });
    expect((await q("select estado from turno where id = $1", [turno.id]))[0]).toMatchObject({
      estado: "cancelado",
    });
  });

  it("registrar el link después limpia el error", async () => {
    const t = await crearTenant();
    const { turno, pago } = await reservar(t);
    await marcarLinkNoDisponible(workerDb, { pagoId: pago.id, codigo: "mp_red", ahora: AHORA });
    await registrarLinkDePago(workerDb, {
      pagoId: pago.id,
      preferenciaId: pref,
      link: LINK,
      ahora: min(AHORA, 1),
    });
    expect(await obtenerLinkSena(appDb, asOwner(t), turno.id)).toEqual({
      estado: "pendiente",
      link: LINK,
      linkError: null,
    });
  });

  it("el código del error se sanitiza y un pago con link no se marca como fallido", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    await marcarLinkNoDisponible(workerDb, {
      pagoId: pago.id,
      codigo: `mp <script>\n${"x".repeat(300)}`,
      ahora: AHORA,
    });
    const fila = await pagoDe(pago.id);
    expect(String(fila.link_error)).toMatch(/^[A-Za-z0-9_.: -]{1,100}$/);
    await registrarLinkDePago(workerDb, {
      pagoId: pago.id,
      preferenciaId: pref,
      link: LINK,
      ahora: AHORA,
    });
    await marcarLinkNoDisponible(workerDb, { pagoId: pago.id, codigo: "mp_red", ahora: AHORA });
    expect(await pagoDe(pago.id)).toMatchObject({ link_pago: LINK, link_error: null });
  });

  it("aislamiento: otro negocio y un turno inexistente no ven nada; solo miembros leen", async () => {
    const t = await crearTenant();
    const otro = await crearTenant("Otro");
    const { turno, pago } = await reservar(t);
    await registrarLinkDePago(workerDb, {
      pagoId: pago.id,
      preferenciaId: pref,
      link: LINK,
      ahora: AHORA,
    });
    expect(await obtenerLinkSena(appDb, asOwner(otro), turno.id)).toBeNull();
    expect(await obtenerLinkSena(appDb, asStaff(t), randomUUID())).toBeNull();
    // Un usuario de otro negocio con el negocioId ajeno no es miembro: RLS lo oculta.
    expect(
      await obtenerLinkSena(appDb, { usuarioId: otro.owner, negocioId: t.negocioId }, turno.id),
    ).toBeNull();
    expect(await obtenerLinkSena(appDb, asStaff(t), turno.id)).toMatchObject({ link: LINK });
    expect(await rechazo(obtenerLinkSena(appDb, asStaff(t), "no-uuid"))).toBeInstanceOf(Error);
  });
});

describe("el link solo lo escribe el worker, una vez", () => {
  it("turnia_app (ni owner ni staff) puede escribir link_pago ni link_error; no tiene ese GRANT", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    for (const set of ["link_pago = 'https://evil.example/x'", "link_error = 'x'"]) {
      expect(
        await sqlstate(
          appDb.transaction(async (tx) => {
            await tx.execute(
              sql`select set_config('app.usuario_id', ${t.owner}, true), set_config('app.negocio_id', ${t.negocioId}, true)`,
            );
            await tx.execute(sql.raw(`update pago set ${set}`));
          }),
        ),
      ).toBe("42501");
    }
    expect(await pagoDe(pago.id)).toMatchObject({ link_pago: null, link_error: null });
  });

  it("el link no se puede cambiar ni borrar una vez guardado, ni pasar a un pago no pendiente (guard, aun como admin)", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    await registrarLinkDePago(workerDb, {
      pagoId: pago.id,
      preferenciaId: pref,
      link: LINK,
      ahora: AHORA,
    });
    expect(
      await sqlstate(
        adminDbPool.query("update pago set link_pago = 'https://x.example/' where id = $1", [
          pago.id,
        ]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        adminDbPool.query("update pago set link_pago = null where id = $1", [pago.id]),
      ),
    ).toBe("23514");
  });

  it("CHECKs: el link es https, acotado y exige preferencia; link y error no conviven", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    expect(
      await sqlstate(
        adminDbPool.query(
          "update pago set preferencia_id = 'p-' || gen_random_uuid()::text, link_pago = 'http://x.example/' where id = $1",
          [pago.id],
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        adminDbPool.query("update pago set link_pago = 'https://x.example/' where id = $1", [
          pago.id,
        ]),
      ),
    ).toBe("23514");
    expect(
      await sqlstate(
        adminDbPool.query(
          "update pago set preferencia_id = 'p-' || gen_random_uuid()::text, link_pago = 'https://x.example/', link_error = 'x' where id = $1",
          [pago.id],
        ),
      ),
    ).toBe("23514");
    expect(await pagoDe(pago.id)).toMatchObject({ preferencia_id: null, link_pago: null });
  });
});

describe("leerPagoParaLink (worker): lo mínimo para crear la preferencia", () => {
  it("devuelve monto, plazo y nombres, sin datos del cliente", async () => {
    const t = await crearTenant("Peluquería Sol");
    const { turno, pago } = await reservar(t);
    const datos = await leerPagoParaLink(workerDb, pago.id);
    expect(datos).toMatchObject({
      pagoId: pago.id,
      negocioId: t.negocioId,
      turnoId: turno.id,
      monto: 3000,
      estado: "pendiente",
      preferenciaId: null,
      link: null,
      turnoEstado: "pendiente_sena",
      negocioNombre: "Peluquería Sol",
      servicioNombre: "Corte de pelo",
    });
    expect(datos?.venceAt?.getTime()).toBe(min(AHORA, 30).getTime());
    expect(JSON.stringify(datos)).not.toContain(CLIENTE.nombre);
    expect(JSON.stringify(datos)).not.toContain(CLIENTE.telefono);
    expect(await leerPagoParaLink(workerDb, randomUUID())).toBeNull();
  });
});

describe("turnia_app no puede plantar preferencia ni link al insertar o actualizar (B1, A1)", () => {
  /** Staff rechaza el pago pendiente (puede: pendiente → rechazado) y deja el turno pendiente_sena sin pago vivo. */
  async function liberarPago(t: Tenant, turnoId: string) {
    await appDb.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('app.usuario_id', ${t.staff}, true), set_config('app.negocio_id', ${t.negocioId}, true)`,
      );
      await tx.execute(sql`update pago set estado = 'rechazado' where turno_id = ${turnoId}`);
    });
  }
  const comoStaff = (t: Tenant, consulta: ReturnType<typeof sql>) =>
    appDb.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('app.usuario_id', ${t.staff}, true), set_config('app.negocio_id', ${t.negocioId}, true)`,
      );
      await tx.execute(consulta);
    });

  it("la repro del verificador: insertar un pago pendiente con preferencia y link falla con 42501", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    await liberarPago(t, turno.id);

    expect(
      await sqlstate(
        comoStaff(
          t,
          sql`insert into pago (negocio_id, turno_id, monto, preferencia_id, link_pago)
              values (${t.negocioId}, ${turno.id}, 3000, 'evil-pref', 'https://evil.example/pay')`,
        ),
      ),
    ).toBe("42501");
    for (const columna of [
      "link_pago",
      "link_error",
      "preferencia_id",
      "mp_payment_id",
      "estado",
    ]) {
      const valor =
        columna === "link_pago"
          ? "'https://evil.example/pay'"
          : columna === "estado"
            ? "'pendiente'"
            : "'x'";
      expect(
        await sqlstate(
          comoStaff(
            t,
            sql.raw(
              `insert into pago (negocio_id, turno_id, monto, ${columna}) values ('${t.negocioId}', '${turno.id}', 3000, ${valor})`,
            ),
          ),
        ),
      ).toBe("42501");
    }
    expect(
      (await q("select count(*)::int as n from pago where turno_id = $1", [turno.id]))[0],
    ).toEqual({ n: 1 });
  });

  it("lo que reservarConSena necesita sigue funcionando: insertar solo negocio, turno y monto", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    await liberarPago(t, turno.id);
    await comoStaff(
      t,
      sql`insert into pago (negocio_id, turno_id, monto) values (${t.negocioId}, ${turno.id}, 3000)`,
    );
    expect(await obtenerLinkSena(appDb, asStaff(t), turno.id)).toEqual({
      estado: "pendiente",
      link: null,
      linkError: null,
    });
  });

  it("guard (defensa en profundidad): ningún rol inserta un pago con preferencia, link o error (23514)", async () => {
    const t = await crearTenant();
    const { turno } = await reservar(t);
    await q("update pago set estado = 'rechazado' where turno_id = $1", [turno.id]);
    for (const columnas of [
      "preferencia_id = 'p'",
      "link_pago = 'https://x.example/'",
      "link_error = 'mp_red'",
    ]) {
      const [columna, valor] = columnas.split(" = ") as [string, string];
      expect(
        await sqlstate(
          adminDbPool.query(
            `insert into pago (negocio_id, turno_id, monto, ${columna}) values ($1, $2, 3000, ${valor})`,
            [t.negocioId, turno.id],
          ),
        ),
      ).toBe("23514");
    }
  });

  it("turnia_app ya no puede escribir preferencia_id (solo el worker crea preferencias): 42501", async () => {
    const t = await crearTenant();
    await reservar(t);
    expect(await sqlstate(comoStaff(t, sql`update pago set preferencia_id = 'junk'`))).toBe(
      "42501",
    );
  });
});

describe("listarPagosSinLink (worker): los pagos cuyo job se perdió (A2)", () => {
  const buscar = async (ahora: Date, minAntiguedadMs = 60_000) =>
    (await listarPagosSinLink(workerDb, { ahora, limite: 1000, minAntiguedadMs })).map(
      (p) => p.pagoId,
    );

  it("devuelve el pago pendiente sin link ni error, con turno vigente y más viejo que el mínimo", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    const lista = await listarPagosSinLink(workerDb, {
      ahora: min(AHORA, 1),
      limite: 1000,
      minAntiguedadMs: 0,
    });
    expect(lista).toContainEqual({ pagoId: pago.id, negocioId: t.negocioId });
    // El pago nació "ahora" (reloj real, 2026): con una antigüedad mínima enorme todavía es muy reciente.
    expect(await buscar(min(AHORA, 1), 20 * 365 * 24 * 3_600_000)).not.toContain(pago.id);
  });

  it("excluye lo que ya tiene link o error y lo que dejó de esperar la seña (plazo vencido)", async () => {
    const t = await crearTenant();
    const conLink = (await reservar(t, "10:00")).pago;
    const conError = (await reservar(t, "11:00")).pago;
    const sinNada = (await reservar(t, "12:00")).pago;
    await registrarLinkDePago(workerDb, {
      pagoId: conLink.id,
      preferenciaId: pref,
      link: LINK,
      ahora: AHORA,
    });
    await marcarLinkNoDisponible(workerDb, {
      pagoId: conError.id,
      codigo: "mp_no_conectado",
      ahora: AHORA,
    });

    const vigente = await buscar(min(AHORA, 5), 0);
    expect(vigente).toContain(sinNada.id);
    expect(vigente).not.toContain(conLink.id);
    expect(vigente).not.toContain(conError.id);
    // Pasado el plazo (vence_at = +30 min) ya no vale la pena crear un link.
    expect(await buscar(min(AHORA, 31), 0)).not.toContain(sinNada.id);
  });

  it("no incluye pagos que dejaron de estar pendientes", async () => {
    const t = await crearTenant();
    const { pago } = await reservar(t);
    await vencerPendientes(workerDb, { ahora: min(AHORA, 31), limite: 100 });
    expect(await buscar(min(AHORA, 5), 0)).not.toContain(pago.id);
  });

  it("valida los parámetros", async () => {
    for (const input of [
      { ahora: AHORA, limite: 0, minAntiguedadMs: 0 },
      { ahora: AHORA, limite: 10, minAntiguedadMs: -1 },
    ]) {
      expect(await codigoPago(listarPagosSinLink(workerDb, input))).toBe("datos_invalidos");
    }
  });
});
