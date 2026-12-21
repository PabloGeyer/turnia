import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { descifrarToken } from "@turnia/core";
import { getDatabaseUrl, schema } from "@turnia/db";
import { tolerateForcedTermination } from "@turnia/db/testing";
import { crearProveedorPagosFalso, type ProveedorPagos } from "@turnia/pagos";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DepsCallback, manejarCallback } from "./callback";
import { claveTokensDesdeEnv } from "./clave";
import { prepararConexion } from "./conectar";
import { conectarCuenta, desconectarCuenta, leerCuenta, listarPagos } from "./cuenta";
import { COOKIE_ESTADO_OAUTH, crearRegistroUsados } from "./estado-oauth";

const migrationsFolder = path.join(process.cwd(), "../../packages/db/drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const appRole = `turnia_test_login_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const appPassword = randomBytes(24).toString("hex");
const REDIRECT = "http://localhost:3000/api/pagos/mp/callback";
const clave = claveTokensDesdeEnv({ NODE_ENV: "test" });

function conUrl(base: string, c: { db?: string; user?: string; password?: string }) {
  const u = new URL(base);
  if (c.db) u.pathname = `/${c.db}`;
  if (c.user) u.username = c.user;
  if (c.password) u.password = c.password;
  return u.toString();
}

let adminPool: Pool;
let dbPool: Pool;
let appPool: Pool;
let db: ReturnType<typeof drizzle<typeof schema>>;
let owner: string;
let staff: string;
let otro: string;
let negocio: string;
let negocio2: string;

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
  const url = conUrl(adminUrl, { db: testDbName });
  dbPool = tolerateForcedTermination(new Pool({ connectionString: url }));
  await migrate(drizzle(dbPool, { schema }), { migrationsFolder });
  await dbPool.query(`create role "${appRole}" login password '${appPassword}' nosuperuser`);
  await dbPool.query(`grant turnia_app to "${appRole}"`);
  const u = await dbPool.query(
    `insert into usuario (email, nombre) values ('o@t.com','O'),('s@t.com','S'),('x@t.com','X') returning id, email`,
  );
  const id = (e: string) => u.rows.find((r) => r.email === e).id as string;
  owner = id("o@t.com");
  staff = id("s@t.com");
  otro = id("x@t.com");
  const n = await dbPool.query(
    `insert into negocio (nombre, rubro) values ('N','barbería'),('M','spa') returning id, nombre`,
  );
  negocio = n.rows.find((r) => r.nombre === "N").id;
  negocio2 = n.rows.find((r) => r.nombre === "M").id;
  await dbPool.query(
    `insert into membresia (usuario_id, negocio_id, rol) values ($1,$4,'owner'),($2,$4,'staff'),($3,$5,'owner'),($1,$5,'staff')`,
    [owner, staff, otro, negocio, negocio2],
  );
  appPool = tolerateForcedTermination(
    new Pool({ connectionString: conUrl(url, { user: appRole, password: appPassword }) }),
  );
  db = drizzle(appPool, { schema });
}, 30_000);

afterAll(async () => {
  await appPool?.end();
  await dbPool?.query(`revoke turnia_app from "${appRole}"`);
  await dbPool?.query(`drop role "${appRole}"`);
  await dbPool?.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

type Ctx = { usuarioId: string; negocioId: string; rol: string } | null;

function armar(ctx: Ctx, proveedor: ProveedorPagos = crearProveedorPagosFalso()) {
  const usados = crearRegistroUsados();
  const deps: DepsCallback = {
    contexto: async () => ctx,
    proveedor,
    redirectUri: REDIRECT,
    clave: () => clave,
    usados,
    ahora: () => new Date(),
    guardar: (c, cuenta) => conectarCuenta(db, c, cuenta),
  };
  return deps;
}

function iniciar(
  usuarioId: string,
  negocioId: string,
  rol: string,
  proveedor: ProveedorPagos = crearProveedorPagosFalso(),
) {
  const r = prepararConexion({
    usuarioId,
    negocioId,
    rol,
    proveedor,
    clientId: "cid",
    redirectUri: REDIRECT,
    clave,
    ahora: new Date(),
  });
  if (!r.ok) throw new Error(r.codigo);
  return r;
}

function pedir(query: string, cookie?: string) {
  return new Request(`http://localhost:3000/api/pagos/mp/callback?${query}`, {
    headers: cookie ? { cookie: `${COOKIE_ESTADO_OAUTH}=${cookie}` } : {},
  });
}

const loc = (r: Response) => r.headers.get("location");
const filas = async (n: string) =>
  (await dbPool.query(`select * from mp_cuenta where negocio_id = $1`, [n])).rows;

describe("prepararConexion", () => {
  it("solo el owner puede iniciar", () => {
    const r = prepararConexion({
      usuarioId: staff,
      negocioId: negocio,
      rol: "staff",
      proveedor: crearProveedorPagosFalso(),
      clientId: "cid",
      redirectUri: REDIRECT,
      clave,
      ahora: new Date(),
    });
    expect(r).toEqual({ ok: false, codigo: "solo_owner" });
  });

  it("con el proveedor real redirige a MP con state y PKCE (sin verifier en la URL)", () => {
    const real: ProveedorPagos = { ...crearProveedorPagosFalso(), modo: "real" };
    real.urlAutorizacion = ({ state, codeChallenge, redirectUri }) =>
      `https://auth.mp.test/a?state=${state}&cc=${codeChallenge}&ru=${encodeURIComponent(redirectUri)}`;
    const r = iniciar(owner, negocio, "owner", real);
    expect(r.url).toContain("https://auth.mp.test/a?state=");
    expect(r.url).toContain("cc=");
    expect(r.url).not.toContain(r.cookie);
  });

  it("con el proveedor falso salta directo al callback con un código de prueba", () => {
    const r = iniciar(owner, negocio, "owner");
    const u = new URL(r.url);
    expect(u.origin + u.pathname).toBe(REDIRECT);
    expect(u.searchParams.get("code")).toBeTruthy();
    expect(u.searchParams.get("state")).toBeTruthy();
  });
});

describe("callback con proveedor falso y base real", () => {
  it("conecta: guarda tokens cifrados (nunca en claro) y redirige con mp=conectado", async () => {
    const proveedor = crearProveedorPagosFalso();
    const ini = iniciar(owner, negocio, "owner", proveedor);
    const u = new URL(ini.url);
    const deps = armar({ usuarioId: owner, negocioId: negocio, rol: "owner" }, proveedor);
    const res = await manejarCallback(pedir(u.searchParams.toString(), ini.cookie), deps);
    expect(res.status).toBe(303);
    expect(loc(res)).toBe("/panel/pagos?mp=conectado");
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/i);

    const [f] = await filas(negocio);
    expect(f.mp_user_id).toBe("falso-user");
    expect(f.access_token_cifrado).toMatch(/^v1:/);
    expect(f.access_token_cifrado).not.toContain("falso-access");
    expect(f.refresh_token_cifrado).not.toContain("falso-refresh");
    expect(descifrarToken(f.access_token_cifrado, clave)).toMatch(/^falso-access-/);
    expect(descifrarToken(f.refresh_token_cifrado, clave)).toMatch(/^falso-refresh-/);
    expect(new Date(f.expira_at).getTime()).toBeGreaterThan(Date.now());

    const cuenta = await leerCuenta(db, { usuarioId: owner, negocioId: negocio });
    expect(cuenta).toMatchObject({ mpUserId: "falso-user" });
    expect(JSON.stringify(cuenta)).not.toContain("cifrado");
  });

  it("reconectar actualiza la misma fila (un upsert, no duplica)", async () => {
    const proveedor = crearProveedorPagosFalso();
    const ini = iniciar(owner, negocio, "owner", proveedor);
    const deps = armar({ usuarioId: owner, negocioId: negocio, rol: "owner" }, proveedor);
    await manejarCallback(pedir(new URL(ini.url).searchParams.toString(), ini.cookie), deps);
    expect(await filas(negocio)).toHaveLength(1);
  });

  it("el staff no puede conectar (ni se intercambia el código)", async () => {
    const proveedor = crearProveedorPagosFalso();
    let llamadas = 0;
    const original = proveedor.intercambiarCodigo;
    proveedor.intercambiarCodigo = (i) => {
      llamadas++;
      return original(i);
    };
    const ini = iniciar(owner, negocio, "owner", proveedor); // cookie válida del owner
    const deps = armar({ usuarioId: staff, negocioId: negocio, rol: "staff" }, proveedor);
    const res = await manejarCallback(
      pedir(new URL(ini.url).searchParams.toString(), ini.cookie),
      deps,
    );
    expect(loc(res)).toBe("/panel/pagos?mp=estado");
    expect(llamadas).toBe(0);
    // staff con su propia cookie: pasa el estado pero no es owner
    const ini2 = prepararConexion({
      usuarioId: staff,
      negocioId: negocio,
      rol: "owner",
      proveedor,
      clientId: "c",
      redirectUri: REDIRECT,
      clave,
      ahora: new Date(),
    });
    if (!ini2.ok) throw new Error("x");
    const res2 = await manejarCallback(
      pedir(new URL(ini2.url).searchParams.toString(), ini2.cookie),
      armar({ usuarioId: staff, negocioId: negocio, rol: "staff" }, proveedor),
    );
    expect(loc(res2)).toBe("/panel/pagos?mp=solo_owner");
    expect(llamadas).toBe(0);
  });

  it("owner con rol mentido: la base (RLS) igual rechaza al staff y no guarda nada", async () => {
    const proveedor = crearProveedorPagosFalso();
    const ini = iniciar(staff, negocio, "owner", proveedor);
    const res = await manejarCallback(
      pedir(new URL(ini.url).searchParams.toString(), ini.cookie),
      armar({ usuarioId: staff, negocioId: negocio, rol: "owner" }, proveedor),
    );
    expect(loc(res)).toBe("/panel/pagos?mp=error");
    expect(await filas(negocio2)).toHaveLength(0);
  });

  it("state ajeno, usado, de otro negocio o sin cookie: no guarda en el negocio", async () => {
    const proveedor = crearProveedorPagosFalso();
    const ini = iniciar(owner, negocio, "owner", proveedor);
    const q = new URL(ini.url).searchParams;
    const base = { usuarioId: owner, negocioId: negocio, rol: "owner" };
    // otro usuario con la cookie del owner
    expect(
      loc(
        await manejarCallback(
          pedir(q.toString(), ini.cookie),
          armar({ ...base, usuarioId: otro, negocioId: negocio2 }, proveedor),
        ),
      ),
    ).toBe("/panel/pagos?mp=estado");
    // otro negocio activo
    expect(
      loc(
        await manejarCallback(
          pedir(q.toString(), ini.cookie),
          armar({ ...base, negocioId: negocio2 }, proveedor),
        ),
      ),
    ).toBe("/panel/pagos?mp=estado");
    // sin cookie
    expect(loc(await manejarCallback(pedir(q.toString()), armar(base, proveedor)))).toBe(
      "/panel/pagos?mp=estado",
    );
    // state distinto
    expect(
      loc(
        await manejarCallback(pedir(`code=falso&state=otro`, ini.cookie), armar(base, proveedor)),
      ),
    ).toBe("/panel/pagos?mp=estado");
    expect(await filas(negocio2)).toHaveLength(0);
  });

  it("un state se usa una sola vez", async () => {
    const proveedor = crearProveedorPagosFalso();
    const ini = iniciar(owner, negocio, "owner", proveedor);
    const deps = armar({ usuarioId: owner, negocioId: negocio, rol: "owner" }, proveedor);
    const q = new URL(ini.url).searchParams.toString();
    expect(loc(await manejarCallback(pedir(q, ini.cookie), deps))).toBe(
      "/panel/pagos?mp=conectado",
    );
    expect(loc(await manejarCallback(pedir(q, ini.cookie), deps))).toBe("/panel/pagos?mp=estado");
  });

  it("error=access_denied → cancelado; código rechazado por MP → error; nada de texto crudo", async () => {
    const proveedor = crearProveedorPagosFalso();
    const deps = armar({ usuarioId: owner, negocioId: negocio, rol: "owner" }, proveedor);
    const a = iniciar(owner, negocio, "owner", proveedor);
    const ra = await manejarCallback(
      pedir(`error=access_denied&error_description=<x>&state=${a.state}`, a.cookie),
      deps,
    );
    expect(loc(ra)).toBe("/panel/pagos?mp=cancelado");
    const b = iniciar(owner, negocio, "owner", proveedor);
    const rb = await manejarCallback(pedir(`code=invalido&state=${b.state}`, b.cookie), deps);
    expect(loc(rb)).toBe("/panel/pagos?mp=error");
    const c = iniciar(owner, negocio, "owner", proveedor);
    const rc = await manejarCallback(pedir(`state=${c.state}`, c.cookie), deps);
    expect(loc(rc)).toBe("/panel/pagos?mp=error");
  });

  it("sin sesión → /ingresar; sin la clave de cifrado → mp=config y no se intercambia el código", async () => {
    const proveedor = crearProveedorPagosFalso();
    const ini = iniciar(owner, negocio, "owner", proveedor);
    const q = new URL(ini.url).searchParams.toString();
    expect(loc(await manejarCallback(pedir(q, ini.cookie), armar(null, proveedor)))).toBe(
      "/ingresar",
    );
    const deps = armar({ usuarioId: owner, negocioId: negocio, rol: "owner" }, proveedor);
    deps.clave = () => claveTokensDesdeEnv({ NODE_ENV: "production" });
    expect(loc(await manejarCallback(pedir(q, ini.cookie), deps))).toBe("/panel/pagos?mp=config");
  });
});

describe("estado, pagos y desconexión", () => {
  it("el staff no ve la cuenta (RLS) y no puede desconectar; el owner sí", async () => {
    expect(await leerCuenta(db, { usuarioId: staff, negocioId: negocio })).toBeNull();
    expect(await desconectarCuenta(db, { usuarioId: staff, negocioId: negocio })).toBe(false);
    expect(await filas(negocio)).toHaveLength(1);
    expect(await desconectarCuenta(db, { usuarioId: owner, negocioId: negocio })).toBe(true);
    expect(await filas(negocio)).toHaveLength(0);
    expect(await leerCuenta(db, { usuarioId: owner, negocioId: negocio })).toBeNull();
  });

  it("listarPagos devuelve los últimos 20 del negocio activo, visibles para el staff", async () => {
    const s = await dbPool.query(
      `insert into servicio (negocio_id, nombre, duracion_min, precio) values ($1,'Corte',30,1000) returning id`,
      [negocio],
    );
    const p = await dbPool.query(
      `insert into profesional (negocio_id, nombre) values ($1,'P') returning id`,
      [negocio],
    );
    await dbPool.query(
      `insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1,$2,$3)`,
      [negocio, p.rows[0].id, s.rows[0].id],
    );
    for (let i = 0; i < 22; i++) {
      const inicio = new Date(Date.now() + (i + 1) * 3_600_000);
      const t = await dbPool.query(
        `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin, ocupado_hasta, estado, vence_at, precio, sena_monto)
         values ($1,$2,$3,'C','+5491100000000',$4,$5,$5,'pendiente_sena',now() + interval '20 minutes',1000,300) returning id`,
        [negocio, p.rows[0].id, s.rows[0].id, inicio, new Date(inicio.getTime() + 1_800_000)],
      );
      await dbPool.query(`insert into pago (negocio_id, turno_id, monto) values ($1,$2,300)`, [
        negocio,
        t.rows[0].id,
      ]);
    }
    const lista = await listarPagos(db, { usuarioId: staff, negocioId: negocio });
    expect(lista).toHaveLength(20);
    expect(lista[0]).toMatchObject({ estado: "pendiente", monto: 300 });
    expect(await listarPagos(db, { usuarioId: otro, negocioId: negocio2 })).toHaveLength(0);
  });
});
