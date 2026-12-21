import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ConfigNegocio, configVacia } from "@turnia/core";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import {
  aplicarConfig,
  ConfigError,
  canonicalizarConfig,
  leerConfig,
  traducirErrorConfig,
} from "./config.js";
import { consultarDisponibilidad } from "./reservas.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const appRoleName = `turnia_test_login_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const appRolePassword = randomBytes(24).toString("hex");

function withDatabase(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function withCredentials(url: string, username: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = username;
  parsed.password = password;
  return parsed.toString();
}

type Db = ReturnType<typeof drizzle<typeof schema>>;

let adminPool: Pool;
let adminDbPool: Pool;
let appPool: Pool;
let appDb: Db;

async function q(text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const result = await adminDbPool.query(text, params);
  return result.rows;
}

async function rechazo(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("se esperaba un rechazo y la promesa se resolvió");
}

/** Config de referencia (README): barbería con dos profesionales. */
function ejemplo(): ConfigNegocio {
  return {
    zonaHoraria: "America/Argentina/Buenos_Aires",
    anticipacion: { minMinutos: 60, maxDias: 30 },
    atiendeFeriados: false,
    sena: { tipo: "fija", valor: 3000, reembolsableHastaHoras: 24 },
    servicios: [
      {
        clave: "corte",
        nombre: "Corte",
        duracionMin: 30,
        precio: 7000,
        margenMin: 0,
        sena: { tipo: "heredar" },
        activo: true,
      },
      {
        clave: "barba",
        nombre: "Barba",
        duracionMin: 20,
        precio: 4000,
        margenMin: 0,
        sena: { tipo: "heredar" },
        activo: true,
      },
      {
        clave: "corte-barba",
        nombre: "Corte + barba",
        duracionMin: 45,
        precio: 10000,
        margenMin: 0,
        sena: { tipo: "heredar" },
        activo: true,
      },
    ],
    profesionales: [
      {
        clave: "lucas",
        nombre: "Lucas",
        servicios: ["corte", "barba", "corte-barba"],
        francos: [],
        activo: true,
      },
      {
        clave: "mati",
        nombre: "Mati",
        servicios: ["corte", "corte-barba"],
        francos: [],
        activo: true,
      },
    ],
    horarios: Object.fromEntries(
      ["mar", "mie", "jue", "vie", "sab"].map((d) => [d, [{ desde: "10:00", hasta: "20:00" }]]),
    ),
    bloqueos: [],
  };
}

/** Config que usa todos los campos: señas propias, horarios propios, francos y bloqueos. */
function completa(): ConfigNegocio {
  const c = ejemplo();
  c.atiendeFeriados = true;
  c.anticipacion = { minMinutos: 120, maxDias: 45 };
  c.sena = { tipo: "porcentaje", valor: 30, reembolsableHastaHoras: 48 };
  const [corte, barba, combo] = c.servicios as [
    ConfigNegocio["servicios"][number],
    ConfigNegocio["servicios"][number],
    ConfigNegocio["servicios"][number],
  ];
  corte.sena = { tipo: "fija", valor: 1500 };
  barba.sena = { tipo: "ninguna" };
  barba.margenMin = 10;
  combo.activo = false;
  c.horarios = {
    mar: [
      { desde: "10:00", hasta: "13:00" },
      { desde: "16:00", hasta: "24:00" },
    ],
    sab: [{ desde: "09:00", hasta: "14:00" }],
  };
  const [lucas, mati] = c.profesionales as [
    ConfigNegocio["profesionales"][number],
    ConfigNegocio["profesionales"][number],
  ];
  lucas.horarios = { lun: [{ desde: "08:00", hasta: "12:00" }] };
  lucas.francos = ["dom", "mie"];
  mati.horarios = {};
  c.bloqueos = [
    { desde: "2030-12-24", hasta: "2030-12-25", motivo: "Navidad" },
    { desde: "2030-02-01T14:00", hasta: "2030-02-01T16:30", profesional: "lucas", motivo: "" },
  ];
  return c;
}

interface Tenant {
  negocioId: string;
  owner: string;
  staff: string;
}
const asOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const asStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });

async function crearTenant(): Promise<Tenant> {
  const owner = randomUUID();
  const staff = randomUUID();
  const negocioId = randomUUID();
  await q("insert into usuario (id, email) values ($1, $2), ($3, $4)", [
    owner,
    `owner-${owner}@turnia.test`,
    staff,
    `staff-${staff}@turnia.test`,
  ]);
  await q("insert into negocio (id, nombre, rubro) values ($1, 'Negocio', 'barbería')", [
    negocioId,
  ]);
  await q(
    "insert into membresia (usuario_id, negocio_id, rol) values ($1, $3, 'owner'), ($2, $3, 'staff')",
    [owner, staff, negocioId],
  );
  return { negocioId, owner, staff };
}

const TABLAS = [
  "config_turnos",
  "servicio",
  "profesional",
  "profesional_servicio",
  "franja_horaria",
  "bloqueo",
  "turno",
] as const;

/** Content snapshot of every config table of a negocio (ids included), to prove "nothing changed". */
async function foto(negocioId: string): Promise<string> {
  const partes: unknown[] = [];
  for (const tabla of TABLAS) {
    partes.push(
      await q(`select * from ${tabla} where negocio_id = $1 order by to_jsonb(${tabla})::text`, [
        negocioId,
      ]),
    );
  }
  return JSON.stringify(partes);
}

async function idsPorClave(tabla: "servicio" | "profesional", negocioId: string) {
  const rows = await q(`select id, clave from ${tabla} where negocio_id = $1`, [negocioId]);
  return new Map(rows.map((r) => [r.clave as string, r.id as string]));
}

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);

  const dbUrl = withDatabase(adminUrl, testDbName);
  adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  await migrate(drizzle(adminDbPool, { schema }), { migrationsFolder });

  await adminDbPool.query(
    `create role "${appRoleName}" login password '${appRolePassword}' nosuperuser`,
  );
  await adminDbPool.query(`grant turnia_app to "${appRoleName}"`);

  appPool = tolerateForcedTermination(
    new Pool({
      connectionString: withCredentials(dbUrl, appRoleName, appRolePassword),
      max: 12,
    }),
  );
  appDb = drizzle(appPool, { schema });
}, 30_000);

afterAll(async () => {
  await appPool.end();
  await adminDbPool.query(`revoke turnia_app from "${appRoleName}"`);
  await adminDbPool.query(`drop role "${appRoleName}"`);
  await adminDbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

describe("leerConfig", () => {
  it("un negocio sin config_turnos devuelve configVacia() y una versión", async () => {
    const t = await crearTenant();
    const leida = await leerConfig(appDb, asOwner(t));
    expect(leida.config).toEqual(configVacia());
    expect(typeof leida.version).toBe("string");
    expect(leida.version.length).toBeGreaterThan(0);
    // Estable mientras nada cambia.
    expect((await leerConfig(appDb, asOwner(t))).version).toBe(leida.version);
  });

  it("el staff puede leer; quien no es miembro recibe sin_acceso", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    expect((await leerConfig(appDb, asStaff(t))).config).toEqual(configVacia());
    const error = await rechazo(
      leerConfig(appDb, { usuarioId: otro.owner, negocioId: t.negocioId }),
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).codigo).toBe("sin_acceso");
  });
});

describe("aplicarConfig: round trip", () => {
  it("aplicar el ejemplo del README y leer devuelve la misma config", async () => {
    const t = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    const res = await aplicarConfig(appDb, asOwner(t), {
      propuesta: ejemplo(),
      versionEsperada: version,
    });
    const leida = await leerConfig(appDb, asOwner(t));
    expect(leida.config).toEqual(canonicalizarConfig(ejemplo()));
    expect(res.version).toBe(leida.version);
    expect(res.version).not.toBe(version);
    expect(res.cambios.length).toBeGreaterThan(0);
    expect(res.cambios.map((c) => c.texto)).toContain(
      "Se agrega el servicio «Corte»: 30 min, $7.000",
    );
    expect(res.desactivados).toEqual([]);
  });

  it("una config con todos los campos (señas, horarios propios, francos, bloqueos, 24:00) vuelve igual", async () => {
    const t = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    await aplicarConfig(appDb, asOwner(t), { propuesta: completa(), versionEsperada: version });
    const leida = await leerConfig(appDb, asOwner(t));
    expect(leida.config).toEqual(canonicalizarConfig(completa()));
    // Las fechas de los bloqueos se guardan en la zona del negocio (UTC-3).
    const bloqueos = await q(
      "select inicio, fin from bloqueo where negocio_id = $1 order by inicio",
      [t.negocioId],
    );
    expect((bloqueos[0] as { inicio: Date; fin: Date }).inicio.toISOString()).toBe(
      "2030-02-01T17:00:00.000Z",
    );
    expect((bloqueos[1] as { inicio: Date; fin: Date }).inicio.toISOString()).toBe(
      "2030-12-24T03:00:00.000Z",
    );
    expect((bloqueos[1] as { inicio: Date; fin: Date }).fin.toISOString()).toBe(
      "2030-12-26T03:00:00.000Z",
    );
  });

  it("aplicar la misma config no cambia nada ni la versión", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const r1 = await aplicarConfig(appDb, asOwner(t), {
      propuesta: completa(),
      versionEsperada: v0,
    });
    const antes = await foto(t.negocioId);
    const r2 = await aplicarConfig(appDb, asOwner(t), {
      propuesta: completa(),
      versionEsperada: r1.version,
    });
    expect(r2.cambios).toEqual([]);
    expect(r2.version).toBe(r1.version);
    expect(await foto(t.negocioId)).toBe(antes);
  });

  it("los francos semanales y los horarios propios vacíos se respetan al reservar", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const c = ejemplo();
    c.horarios = { mar: [{ desde: "10:00", hasta: "12:00" }] };
    (c.profesionales[0] as ConfigNegocio["profesionales"][number]).francos = ["mar"];
    await aplicarConfig(appDb, asOwner(t), { propuesta: c, versionEsperada: v0 });
    const servicios = await idsPorClave("servicio", t.negocioId);
    const profesionales = await idsPorClave("profesional", t.negocioId);
    const consulta = (profesionalId: string) =>
      consultarDisponibilidad(appDb, asOwner(t), {
        servicioId: servicios.get("corte") as string,
        profesionalId,
        desde: "2030-01-08", // martes
        hasta: "2030-01-08",
        ahora: new Date("2030-01-06T15:00:00Z"),
      });
    expect(await consulta(profesionales.get("lucas") as string)).toEqual([]);
    expect((await consulta(profesionales.get("mati") as string)).length).toBeGreaterThan(0);

    // Con horarios propios vacíos, Mati deja de atender aunque el negocio abra.
    const v1 = (await leerConfig(appDb, asOwner(t))).version;
    const sinMati = structuredClone(c);
    (sinMati.profesionales[1] as ConfigNegocio["profesionales"][number]).horarios = {};
    await aplicarConfig(appDb, asOwner(t), { propuesta: sinMati, versionEsperada: v1 });
    expect(await consulta(profesionales.get("mati") as string).catch((e: unknown) => e)).toEqual(
      [],
    );
  });
});

describe("aplicarConfig: edición", () => {
  it("solo cambia lo que dice el diff y conserva los demás registros", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const r0 = await aplicarConfig(appDb, asOwner(t), {
      propuesta: ejemplo(),
      versionEsperada: v0,
    });
    const idsAntes = await idsPorClave("servicio", t.negocioId);
    const profAntes = await idsPorClave("profesional", t.negocioId);
    const franjasAntes = await q(
      "select id from franja_horaria where negocio_id = $1 order by id",
      [t.negocioId],
    );
    const barbaAntes = await q("select * from servicio where id = $1", [idsAntes.get("barba")]);

    const editada = ejemplo();
    (editada.servicios[0] as ConfigNegocio["servicios"][number]).precio = 7700;
    editada.servicios.push({
      clave: "alisado",
      nombre: "Alisado",
      duracionMin: 120,
      precio: 35000,
      margenMin: 0,
      sena: { tipo: "heredar" },
      activo: true,
    });
    (editada.profesionales[1] as ConfigNegocio["profesionales"][number]).servicios.push("alisado");

    const res = await aplicarConfig(appDb, asOwner(t), {
      propuesta: editada,
      versionEsperada: r0.version,
    });
    expect(res.cambios.map((c) => c.texto)).toEqual([
      "Se agrega el servicio «Alisado»: 2 h, $35.000",
      "Servicio «Corte»: precio de $7.000 a $7.700",
      "Profesional «Mati»: servicios de Corte, Corte + barba a Alisado, Corte, Corte + barba",
    ]);
    expect((await leerConfig(appDb, asOwner(t))).config).toEqual(canonicalizarConfig(editada));

    const idsDespues = await idsPorClave("servicio", t.negocioId);
    for (const clave of ["corte", "barba", "corte-barba"]) {
      expect(idsDespues.get(clave)).toBe(idsAntes.get(clave));
    }
    expect(await idsPorClave("profesional", t.negocioId)).toEqual(profAntes);
    expect(
      await q("select id from franja_horaria where negocio_id = $1 order by id", [t.negocioId]),
    ).toEqual(franjasAntes);
    expect(await q("select * from servicio where id = $1", [idsAntes.get("barba")])).toEqual(
      barbaAntes,
    );
  });
});

describe("aplicarConfig: permisos y aislamiento", () => {
  it("el staff recibe solo_owner y no cambia nada", async () => {
    const t = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    const antes = await foto(t.negocioId);
    const error = await rechazo(
      aplicarConfig(appDb, asStaff(t), { propuesta: ejemplo(), versionEsperada: version }),
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).codigo).toBe("solo_owner");
    expect(await foto(t.negocioId)).toBe(antes);
  });

  it("el owner de otro negocio no puede aplicar sobre este y no cambia nada", async () => {
    const t = await crearTenant();
    const otro = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    const antes = await foto(t.negocioId);
    const antesOtro = await foto(otro.negocioId);
    const error = await rechazo(
      aplicarConfig(
        appDb,
        { usuarioId: otro.owner, negocioId: t.negocioId },
        { propuesta: ejemplo(), versionEsperada: version },
      ),
    );
    expect((error as ConfigError).codigo).toBe("solo_owner");
    expect(await foto(t.negocioId)).toBe(antes);
    expect(await foto(otro.negocioId)).toBe(antesOtro);
  });

  it("aplicar en un negocio no toca la config de otro", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const vb = (await leerConfig(appDb, asOwner(b))).version;
    await aplicarConfig(appDb, asOwner(b), { propuesta: ejemplo(), versionEsperada: vb });
    const antesB = await foto(b.negocioId);
    const va = (await leerConfig(appDb, asOwner(a))).version;
    // Mismas claves en otro negocio: no chocan.
    await aplicarConfig(appDb, asOwner(a), { propuesta: completa(), versionEsperada: va });
    expect(await foto(b.negocioId)).toBe(antesB);
    expect((await leerConfig(appDb, asOwner(b))).config).toEqual(canonicalizarConfig(ejemplo()));
  });
});

describe("aplicarConfig: versión optimista y validación", () => {
  it("una versión desactualizada se rechaza y no cambia nada", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const r = await aplicarConfig(appDb, asOwner(t), { propuesta: ejemplo(), versionEsperada: v0 });
    const antes = await foto(t.negocioId);
    const otra = ejemplo();
    (otra.servicios[0] as ConfigNegocio["servicios"][number]).precio = 1;
    const error = await rechazo(
      aplicarConfig(appDb, asOwner(t), { propuesta: otra, versionEsperada: v0 }),
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).codigo).toBe("version_desactualizada");
    expect((error as ConfigError).message).toMatch(/cambió/);
    expect(await foto(t.negocioId)).toBe(antes);
    expect((await leerConfig(appDb, asOwner(t))).version).toBe(r.version);
  });

  it("una propuesta inválida se rechaza con mensajes en español y no cambia nada", async () => {
    const t = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    const antes = await foto(t.negocioId);
    const mala = ejemplo();
    (mala.servicios[0] as ConfigNegocio["servicios"][number]).precio = -5;
    (mala.profesionales[0] as ConfigNegocio["profesionales"][number]).servicios.push("fantasma");
    const error = await rechazo(
      aplicarConfig(appDb, asOwner(t), { propuesta: mala, versionEsperada: version }),
    );
    expect(error).toBeInstanceOf(ConfigError);
    const e = error as ConfigError;
    expect(e.codigo).toBe("propuesta_invalida");
    expect(e.mensajes).toContain(
      "servicios.0.precio: El precio debe ser un número entero de pesos, mayor o igual a 0",
    );
    expect(e.mensajes).toContain(
      "profesionales.0.servicios.3: El profesional «lucas» hace el servicio «fantasma», que no existe",
    );
    expect(await foto(t.negocioId)).toBe(antes);
    // Basura que ni es un objeto.
    const e2 = await rechazo(
      aplicarConfig(appDb, asOwner(t), { propuesta: "hola", versionEsperada: version }),
    );
    expect((e2 as ConfigError).codigo).toBe("propuesta_invalida");
  });

  it("dos aplicarConfig concurrentes con la misma versión: exactamente una gana", async () => {
    const t = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    const a = ejemplo();
    const b = ejemplo();
    (b.servicios[0] as ConfigNegocio["servicios"][number]).precio = 9999;
    const resultados = await Promise.allSettled([
      aplicarConfig(appDb, asOwner(t), { propuesta: a, versionEsperada: version }),
      aplicarConfig(appDb, asOwner(t), { propuesta: b, versionEsperada: version }),
      aplicarConfig(appDb, asOwner(t), { propuesta: a, versionEsperada: version }),
    ]);
    const ok = resultados.filter((r) => r.status === "fulfilled");
    const fallos = resultados.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(fallos).toHaveLength(2);
    for (const f of fallos) {
      expect(f.reason).toBeInstanceOf(ConfigError);
      expect((f.reason as ConfigError).codigo).toBe("version_desactualizada");
    }
    const leida = await leerConfig(appDb, asOwner(t));
    const ganadora = ok[0] as PromiseFulfilledResult<{ version: string }>;
    expect(leida.version).toBe(ganadora.value.version);
  });
});

describe("aplicarConfig: bajas con turnos", () => {
  async function conTurno(t: Tenant, inicio: string, estado = "reservado") {
    const servicios = await idsPorClave("servicio", t.negocioId);
    const profesionales = await idsPorClave("profesional", t.negocioId);
    const ini = new Date(inicio);
    const fin = new Date(ini.getTime() + 30 * 60_000);
    const [row] = await q(
      `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, precio, sena_monto, estado)
       values ($1, $2, $3, 'Cliente', '+5491100000000', $4, $5, $5, 7000, 3000, $6) returning *`,
      [t.negocioId, profesionales.get("lucas"), servicios.get("corte"), ini, fin, estado],
    );
    return row as Record<string, unknown>;
  }

  it("un servicio con turnos futuros se desactiva, no se borra, y los turnos quedan intactos", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const r0 = await aplicarConfig(appDb, asOwner(t), {
      propuesta: ejemplo(),
      versionEsperada: v0,
    });
    const turno = await conTurno(t, "2099-01-05T13:00:00Z");

    const sinCorte = ejemplo();
    sinCorte.servicios = sinCorte.servicios.filter((s) => s.clave !== "corte");
    for (const p of sinCorte.profesionales) p.servicios = p.servicios.filter((s) => s !== "corte");
    const res = await aplicarConfig(appDb, asOwner(t), {
      propuesta: sinCorte,
      versionEsperada: r0.version,
    });

    expect(res.cambios.map((c) => c.texto)).toContain("Se elimina el servicio «Corte»");
    expect(res.desactivados).toEqual([
      { entidad: "servicio", clave: "corte", nombre: "Corte", turnosFuturos: 1 },
    ]);
    const filas = await q(
      "select activo, precio from servicio where negocio_id = $1 and clave = 'corte'",
      [t.negocioId],
    );
    expect(filas).toEqual([{ activo: false, precio: 7000 }]);
    const [despues] = await q("select * from turno where id = $1", [turno.id]);
    expect(despues).toEqual(turno);
    expect(Number((despues as { precio: number }).precio)).toBe(7000);

    // La config leída lo muestra inactivo y sin profesionales; pedir lo mismo otra vez no rompe.
    const leida = (await leerConfig(appDb, asOwner(t))).config;
    expect(leida.servicios.find((s) => s.clave === "corte")?.activo).toBe(false);
    await aplicarConfig(appDb, asOwner(t), {
      propuesta: sinCorte,
      versionEsperada: res.version,
    });
    expect(await q("select 1 from turno where id = $1", [turno.id])).toHaveLength(1);
  });

  it("un profesional con turnos futuros se desactiva y sus turnos quedan intactos", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const r0 = await aplicarConfig(appDb, asOwner(t), {
      propuesta: ejemplo(),
      versionEsperada: v0,
    });
    const turno = await conTurno(t, "2099-01-05T13:00:00Z");
    const sinLucas = ejemplo();
    sinLucas.profesionales = sinLucas.profesionales.filter((p) => p.clave !== "lucas");
    const res = await aplicarConfig(appDb, asOwner(t), {
      propuesta: sinLucas,
      versionEsperada: r0.version,
    });
    expect(res.desactivados).toEqual([
      { entidad: "profesional", clave: "lucas", nombre: "Lucas", turnosFuturos: 1 },
    ]);
    expect(
      await q("select activo from profesional where negocio_id = $1 and clave = 'lucas'", [
        t.negocioId,
      ]),
    ).toEqual([{ activo: false }]);
    expect((await q("select * from turno where id = $1", [turno.id]))[0]).toEqual(turno);
  });

  it("un servicio solo con turnos pasados también se desactiva (no se pierde el historial)", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const r0 = await aplicarConfig(appDb, asOwner(t), {
      propuesta: ejemplo(),
      versionEsperada: v0,
    });
    await conTurno(t, "2020-01-07T13:00:00Z", "completado");
    const sinCorte = ejemplo();
    sinCorte.servicios = sinCorte.servicios.filter((s) => s.clave !== "corte");
    for (const p of sinCorte.profesionales) p.servicios = p.servicios.filter((s) => s !== "corte");
    const res = await aplicarConfig(appDb, asOwner(t), {
      propuesta: sinCorte,
      versionEsperada: r0.version,
    });
    expect(res.desactivados).toEqual([
      { entidad: "servicio", clave: "corte", nombre: "Corte", turnosFuturos: 0 },
    ]);
    expect(await q("select 1 from turno where negocio_id = $1", [t.negocioId])).toHaveLength(1);
  });

  it("sin turnos, quitar un servicio y un profesional los borra", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const r0 = await aplicarConfig(appDb, asOwner(t), {
      propuesta: ejemplo(),
      versionEsperada: v0,
    });
    const menos = ejemplo();
    menos.servicios = menos.servicios.filter((s) => s.clave !== "barba");
    menos.profesionales = menos.profesionales.filter((p) => p.clave !== "mati");
    for (const p of menos.profesionales) p.servicios = p.servicios.filter((s) => s !== "barba");
    const res = await aplicarConfig(appDb, asOwner(t), {
      propuesta: menos,
      versionEsperada: r0.version,
    });
    expect(res.desactivados).toEqual([]);
    expect((await leerConfig(appDb, asOwner(t))).config).toEqual(canonicalizarConfig(menos));
    expect(await q("select 1 from servicio where negocio_id = $1", [t.negocioId])).toHaveLength(2);
    expect(await q("select 1 from profesional where negocio_id = $1", [t.negocioId])).toHaveLength(
      1,
    );
  });
});

describe("aislamiento entre negocios (matriz)", () => {
  const hash = async (negocioId: string) =>
    createHash("sha256")
      .update(await foto(negocioId))
      .digest("hex");

  it("ningún intento cruzado cambia nada: hash idéntico de ambos negocios", async () => {
    const a = await crearTenant();
    const b = await crearTenant();
    const vb0 = (await leerConfig(appDb, asOwner(b))).version;
    await aplicarConfig(appDb, asOwner(b), { propuesta: ejemplo(), versionEsperada: vb0 });
    const va = (await leerConfig(appDb, asOwner(a))).version;
    const vb = (await leerConfig(appDb, asOwner(b))).version;
    const antesA = await hash(a.negocioId);
    const antesB = await hash(b.negocioId);
    const casos: [string, { usuarioId: string; negocioId: string }][] = [
      ["staff A → A", { usuarioId: a.staff, negocioId: a.negocioId }],
      ["owner B → A", { usuarioId: b.owner, negocioId: a.negocioId }],
      ["staff B → A", { usuarioId: b.staff, negocioId: a.negocioId }],
      ["usuario cualquiera → A", { usuarioId: randomUUID(), negocioId: a.negocioId }],
      ["owner A → B", { usuarioId: a.owner, negocioId: b.negocioId }],
      ["owner A → negocio inexistente", { usuarioId: a.owner, negocioId: randomUUID() }],
    ];
    for (const [nombre, ctx] of casos) {
      const version = ctx.negocioId === b.negocioId ? vb : va;
      const e = await rechazo(
        aplicarConfig(appDb, ctx, { propuesta: completa(), versionEsperada: version }),
      );
      expect(e, nombre).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).codigo, nombre).toBe("solo_owner");
      if (ctx.usuarioId === a.staff) {
        // El staff sí puede leer su propio negocio.
        expect((await leerConfig(appDb, ctx)).version, nombre).toBe(va);
        continue;
      }
      const l = await rechazo(leerConfig(appDb, ctx));
      expect((l as ConfigError).codigo, nombre).toBe("sin_acceso");
    }
    expect(await hash(a.negocioId)).toBe(antesA);
    expect(await hash(b.negocioId)).toBe(antesB);
  });

  it("un id que no es UUID se rechaza con sin_acceso, no con un Error pelado", async () => {
    const t = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    const malos = ["not-a-uuid", "'; drop table servicio;--", ""];
    for (const malo of malos) {
      for (const ctx of [
        { usuarioId: t.owner, negocioId: malo },
        { usuarioId: malo, negocioId: t.negocioId },
      ]) {
        for (const e of [
          await rechazo(leerConfig(appDb, ctx)),
          await rechazo(
            aplicarConfig(appDb, ctx, { propuesta: ejemplo(), versionEsperada: version }),
          ),
        ]) {
          expect(e).toBeInstanceOf(ConfigError);
          expect((e as ConfigError).codigo).toBe("sin_acceso");
          expect((e as ConfigError).message).not.toMatch(/UUID|select|insert/i);
        }
      }
    }
  });
});

describe("atomicidad", () => {
  it("un fallo en el último paso deshace todo y no filtra texto de la base", async () => {
    const t = await crearTenant();
    const v0 = (await leerConfig(appDb, asOwner(t))).version;
    const r0 = await aplicarConfig(appDb, asOwner(t), {
      propuesta: ejemplo(),
      versionEsperada: v0,
    });
    await q(
      "create function config_test_boom() returns trigger language plpgsql as $$ begin raise exception 'BOOM secret sql text'; end $$",
    );
    await q(
      "create trigger config_test_boom before insert on bloqueo for each row execute function config_test_boom()",
    );
    try {
      const antes = await foto(t.negocioId);
      const c = ejemplo();
      (c.servicios[0] as ConfigNegocio["servicios"][number]).precio = 9999;
      (c.profesionales[0] as ConfigNegocio["profesionales"][number]).nombre = "Otro";
      c.horarios = { vie: [{ desde: "08:00", hasta: "09:00" }] };
      c.servicios.push({
        clave: "nuevo",
        nombre: "Nuevo",
        duracionMin: 15,
        precio: 1,
        margenMin: 0,
        sena: { tipo: "heredar" },
        activo: true,
      });
      c.bloqueos = [{ desde: "2030-02-01", hasta: "2030-02-01", motivo: "x" }];
      const e = await rechazo(
        aplicarConfig(appDb, asOwner(t), { propuesta: c, versionEsperada: r0.version }),
      );
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).codigo).toBe("error_base");
      expect((e as ConfigError).message).not.toMatch(/BOOM|secret|insert|bloqueo/i);
      expect(await foto(t.negocioId)).toBe(antes);
      expect((await leerConfig(appDb, asOwner(t))).version).toBe(r0.version);
    } finally {
      await q("drop trigger config_test_boom on bloqueo");
      await q("drop function config_test_boom()");
    }
  });
});

describe("límites de la propuesta", () => {
  it("un desborde numérico, un texto enorme o con NUL es propuesta_invalida y no cambia nada", async () => {
    const t = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    const antes = await foto(t.negocioId);
    const edits: [string, (c: ConfigNegocio) => void, string][] = [
      [
        "precio",
        (c) => {
          (c.servicios[0] as { precio: number }).precio = 2 ** 40;
        },
        "El precio no puede superar $10.000.000",
      ],
      [
        "duración",
        (c) => {
          (c.servicios[0] as { duracionMin: number }).duracionMin = 2 ** 31;
        },
        "La duración no puede superar los 1440 minutos (24 h)",
      ],
      [
        "margen",
        (c) => {
          (c.servicios[0] as { margenMin: number }).margenMin = 100_000;
        },
        "El margen no puede superar los 240 minutos",
      ],
      [
        "seña",
        (c) => {
          c.sena = { tipo: "fija", valor: 2 ** 40, reembolsableHastaHoras: 24 };
        },
        "La seña fija no puede superar $10.000.000",
      ],
      [
        "anticipación",
        (c) => {
          c.anticipacion.minMinutos = 2 ** 40;
        },
        "La anticipación mínima no puede superar los 10080 minutos (7 días)",
      ],
      [
        "días",
        (c) => {
          c.anticipacion.maxDias = 2 ** 31;
        },
        "La anticipación máxima no puede superar los 365 días",
      ],
      [
        "reembolso",
        (c) => {
          c.sena.reembolsableHastaHoras = 2 ** 31;
        },
        "Las horas de reembolso no pueden superar las 720",
      ],
      [
        "nombre enorme",
        (c) => {
          (c.servicios[0] as { nombre: string }).nombre = "x".repeat(100_000);
        },
        "El nombre no puede superar los 80 caracteres",
      ],
      [
        "nombre con NUL",
        (c) => {
          (c.servicios[0] as { nombre: string }).nombre = "a\u0000b";
        },
        "El texto no puede tener caracteres de control",
      ],
      [
        "motivo enorme",
        (c) => {
          c.bloqueos = [{ desde: "2030-02-01", hasta: "2030-02-01", motivo: "m".repeat(5000) }];
        },
        "El motivo no puede superar los 200 caracteres",
      ],
    ];
    for (const [nombre, edit, mensaje] of edits) {
      const c = ejemplo();
      edit(c);
      const e = await rechazo(
        aplicarConfig(appDb, asOwner(t), { propuesta: c, versionEsperada: version }),
      );
      expect(e, nombre).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).codigo, nombre).toBe("propuesta_invalida");
      expect((e as ConfigError).mensajes.join("\n"), nombre).toContain(mensaje);
      expect((e as ConfigError).message, nombre).not.toMatch(/insert|select|violates|SQLSTATE/i);
    }
    expect(await foto(t.negocioId)).toBe(antes);
  });

  it("los valores máximos se aplican y se leen de vuelta", async () => {
    const t = await crearTenant();
    const { version } = await leerConfig(appDb, asOwner(t));
    const c = ejemplo();
    const s = c.servicios[0] as ConfigNegocio["servicios"][number];
    s.precio = 10_000_000;
    s.duracionMin = 1440;
    s.margenMin = 240;
    s.nombre = "ñ".repeat(80);
    c.sena = { tipo: "fija", valor: 10_000_000, reembolsableHastaHoras: 720 };
    c.anticipacion = { minMinutos: 10_080, maxDias: 365 };
    await aplicarConfig(appDb, asOwner(t), { propuesta: c, versionEsperada: version });
    expect((await leerConfig(appDb, asOwner(t))).config).toEqual(canonicalizarConfig(c));
  });
});

describe("errores de la base", () => {
  it("traducirErrorConfig no filtra SQL ni SQLSTATE crudos", () => {
    const crudo = Object.assign(new Error('Failed query: insert into servicio ... params: "Ana"'), {
      cause: { code: "23514", constraint: "servicio_precio_check" },
    });
    const e = traducirErrorConfig(crudo) as ConfigError;
    expect(e).toBeInstanceOf(ConfigError);
    expect(e.codigo).toBe("error_base");
    expect(e.message).not.toMatch(/insert|Failed query|23514|servicio_precio_check|Ana/);
    const permiso = traducirErrorConfig({ cause: { code: "42501" } }) as ConfigError;
    expect(permiso.codigo).toBe("solo_owner");
    const dominio = new ConfigError("version_desactualizada", "x");
    expect(traducirErrorConfig(dominio)).toBe(dominio);
  });
});

describe("migración 0011: claves de filas existentes", () => {
  it("rellena claves únicas y deterministas a partir del nombre", async () => {
    const dbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
    const carpeta = mkdtempSync(path.join(tmpdir(), "turnia-mig-"));
    await adminPool.query(`create database "${dbName}"`);
    const pool = tolerateForcedTermination(
      new Pool({ connectionString: withDatabase(adminUrl, dbName) }),
    );
    try {
      cpSync(migrationsFolder, carpeta, { recursive: true });
      const journalPath = path.join(carpeta, "meta/_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: { tag: string }[];
      };
      const completo = JSON.stringify(journal);
      journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) < 11);
      writeFileSync(journalPath, JSON.stringify(journal));
      await migrate(drizzle(pool, { schema }), { migrationsFolder: carpeta });

      const negocio = randomUUID();
      const otro = randomUUID();
      await pool.query(
        "insert into negocio (id, nombre, rubro) values ($1, 'A', 'x'), ($2, 'B', 'x')",
        [negocio, otro],
      );
      await pool.query(
        `insert into servicio (negocio_id, nombre, duracion_min, precio, created_at) values
         ($1, 'Corte + Barba', 30, 1, now() - interval '2 days'),
         ($1, 'corte  barba!', 30, 1, now() - interval '1 day'),
         ($1, 'Depilación Ñandú', 30, 1, now() + interval '1 hour'),
         ($1, '***', 30, 1, now() + interval '2 hours'),
         ($2, 'Corte + Barba', 30, 1, now())`,
        [negocio, otro],
      );
      await pool.query(
        "insert into profesional (negocio_id, nombre) values ($1, 'María José'), ($2, 'María José')",
        [negocio, otro],
      );

      writeFileSync(journalPath, completo);
      await migrate(drizzle(pool, { schema }), { migrationsFolder: carpeta });

      const servicios = await pool.query(
        "select nombre, clave from servicio where negocio_id = $1 order by created_at, nombre",
        [negocio],
      );
      const claves = servicios.rows.map((r: { clave: string }) => r.clave);
      expect(claves[0]).toBe("corte-barba");
      expect(claves[1]).toMatch(/^corte-barba-[0-9a-f]{8}$/);
      expect(claves[2]).toBe("depilacion-nandu");
      expect(claves[3]).toBe("servicio");
      const profesional = await pool.query("select clave from profesional order by negocio_id");
      expect(profesional.rows.map((r: { clave: string }) => r.clave)).toEqual([
        "maria-jose",
        "maria-jose",
      ]);
      const forzado = await pool.query(
        "select relname, relforcerowsecurity from pg_class where relname in ('servicio','profesional')",
      );
      for (const r of forzado.rows) expect(r.relforcerowsecurity).toBe(true);
    } finally {
      await pool.end();
      await adminPool.query(`drop database if exists "${dbName}" with (force)`);
      rmSync(carpeta, { recursive: true, force: true });
    }
  }, 30_000);
});
