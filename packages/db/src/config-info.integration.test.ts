import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ConfigNegocio, configVacia, type InfoNegocioConfig } from "@turnia/core";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import { aplicarConfig, canonicalizarConfig, leerConfig, versionDe } from "./config.js";
import * as schema from "./schema.js";
import {
  crearEntorno,
  migrationsFolder as drizzleFolder,
  type Entorno,
  type Tenant,
} from "./test-harness.js";
import { tolerateForcedTermination } from "./test-utils.js";

// Fase 5 · S8: `ConfigNegocio.info` se persiste en `config_turnos.info` (jsonb, validado por el esquema de core).

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
});
afterAll(async () => {
  await env.cerrar();
});

const INFO: InfoNegocioConfig = {
  direccion: "Av. Corrientes 1234, CABA",
  comoLlegar: "Subte B, estación Callao",
  mediosDePago: ["efectivo", "otro"],
  otroMedioDePago: "Cuenta DNI",
  datosUtiles: [
    { pregunta: "¿Tienen estacionamiento?", respuesta: "Sí, en la puerta." },
    { pregunta: "¿Aceptan mascotas?", respuesta: "No." },
  ],
};

const ctxOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const ctxStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });

async function aplicar(t: Tenant, propuesta: unknown) {
  const { version } = await leerConfig(env.appDb, ctxOwner(t));
  return aplicarConfig(env.appDb, ctxOwner(t), { propuesta, versionEsperada: version });
}

describe("info del negocio en la config (S8)", () => {
  it("sin nada guardado leerConfig no trae info (equivale a infoVacia) y un negocio con config sin info tampoco", async () => {
    const t = await env.crearTenant();
    const { config } = await leerConfig(env.appDb, ctxOwner(t));
    expect(config).toEqual(configVacia());
    expect("info" in config).toBe(false);

    await aplicar(t, configVacia());
    const despues = await leerConfig(env.appDb, ctxOwner(t));
    expect("info" in despues.config).toBe(false);
  });

  it("round trip: lo que se aplica es lo que se lee (forma canónica) y el staff también lo lee", async () => {
    const t = await env.crearTenant();
    const propuesta: ConfigNegocio = { ...configVacia(), info: INFO };
    const r = await aplicar(t, propuesta);

    const leida = await leerConfig(env.appDb, ctxOwner(t));
    expect(leida.config.info).toEqual(canonicalizarConfig(propuesta).info);
    expect(leida.config.info?.direccion).toBe("Av. Corrientes 1234, CABA");
    expect(leida.version).toBe(r.version);
    expect(r.cambios.some((c) => c.grupo === "info")).toBe(true);

    const staff = await leerConfig(env.appDb, ctxStaff(t));
    expect(staff.config.info).toEqual(leida.config.info);
    // Es la fila misma: una columna jsonb en config_turnos.
    const [fila] = await env.q("select info from config_turnos where negocio_id = $1", [
      t.negocioId,
    ]);
    expect((fila?.info as { direccion: string } | undefined)?.direccion).toBe(
      "Av. Corrientes 1234, CABA",
    );
  });

  it("la forma canónica no depende del orden de carga: medios en el orden de la lista y datos por pregunta", async () => {
    const t = await env.crearTenant();
    await aplicar(t, {
      ...configVacia(),
      info: {
        ...INFO,
        mediosDePago: ["otro", "efectivo"],
        datosUtiles: [...INFO.datosUtiles].reverse(),
      },
    });
    const a = await leerConfig(env.appDb, ctxOwner(t));
    const t2 = await env.crearTenant();
    await aplicar(t2, { ...configVacia(), info: INFO });
    const b = await leerConfig(env.appDb, ctxOwner(t2));
    expect(a.config.info).toEqual(b.config.info);
    expect(a.version).toBe(b.version);
  });

  it("la versión cambia cuando SOLO cambia la info; una info vacía equivale a no tener info", async () => {
    const t = await env.crearTenant();
    const v0 = (await leerConfig(env.appDb, ctxOwner(t))).version;
    const r1 = await aplicar(t, { ...configVacia(), info: INFO });
    expect(r1.version).not.toBe(v0);
    const r2 = await aplicar(t, { ...configVacia(), info: { ...INFO, direccion: "Otra 99" } });
    expect(r2.version).not.toBe(r1.version);
    expect(r2.cambios.map((c) => c.grupo)).toEqual(["info"]);

    // La versión vieja ya no sirve.
    await expect(
      aplicarConfig(env.appDb, ctxOwner(t), {
        propuesta: { ...configVacia(), info: INFO },
        versionEsperada: r1.version,
      }),
    ).rejects.toMatchObject({ codigo: "version_desactualizada" });

    // Quitar la info: {mediosDePago: [], datosUtiles: []} == ausente.
    const r3 = await aplicar(t, { ...configVacia(), info: { mediosDePago: [], datosUtiles: [] } });
    expect(r3.version).toBe(v0);
    const leida = await leerConfig(env.appDb, ctxOwner(t));
    expect("info" in leida.config).toBe(false);
    const [fila] = await env.q("select info from config_turnos where negocio_id = $1", [
      t.negocioId,
    ]);
    expect(fila?.info).toBeNull();
    expect(versionDe(configVacia())).toBe(v0);
  });

  it("aplicar sin info (propuesta anterior a la Fase 5) quita la info guardada y lo informa como cambio", async () => {
    const t = await env.crearTenant();
    await aplicar(t, { ...configVacia(), info: INFO });
    const r = await aplicar(t, configVacia());
    expect(r.cambios.some((c) => c.grupo === "info")).toBe(true);
    expect("info" in (await leerConfig(env.appDb, ctxOwner(t))).config).toBe(false);
  });

  it("el staff no puede aplicar: solo_owner y la info no cambia", async () => {
    const t = await env.crearTenant();
    const base = await aplicar(t, { ...configVacia(), info: INFO });
    await expect(
      aplicarConfig(env.appDb, ctxStaff(t), {
        propuesta: { ...configVacia(), info: { ...INFO, direccion: "Hackeada 1" } },
        versionEsperada: base.version,
      }),
    ).rejects.toMatchObject({ codigo: "solo_owner" });
    const leida = await leerConfig(env.appDb, ctxOwner(t));
    expect(leida.config.info?.direccion).toBe(INFO.direccion);
    expect(leida.version).toBe(base.version);
  });

  it("info inválida: propuesta_invalida con mensajes en español y no cambia nada", async () => {
    const t = await env.crearTenant();
    const base = await aplicar(t, { ...configVacia(), info: INFO });
    const casos: [unknown, RegExp][] = [
      [{ ...INFO, direccion: "   " }, /direccion: La dirección no puede estar vacía/],
      [{ ...INFO, mediosDePago: ["bitcoin"] }, /mediosDePago\.0: Los medios de pago deben ser/],
      [
        { ...INFO, mediosDePago: ["otro"], otroMedioDePago: undefined },
        /otroMedioDePago: Si el medio de pago es «otro»/,
      ],
      [{ ...INFO, extra: 1 }, /info/],
      ["hola", /info/],
    ];
    for (const [info, mensaje] of casos) {
      const error = await aplicar(t, { ...configVacia(), info }).catch((e) => e);
      expect(error).toMatchObject({ codigo: "propuesta_invalida" });
      expect((error as { mensajes: string[] }).mensajes.join("\n")).toMatch(mensaje);
    }
    const leida = await leerConfig(env.appDb, ctxOwner(t));
    expect(leida.version).toBe(base.version);
    expect(leida.config.info).toEqual(canonicalizarConfig({ ...configVacia(), info: INFO }).info);
  });

  it("la base rechaza un info que no sea un objeto (cinturón extra al esquema de core)", async () => {
    const t = await env.crearTenant();
    await aplicar(t, configVacia());
    await expect(
      env.q("update config_turnos set info = '[1]'::jsonb where negocio_id = $1", [t.negocioId]),
    ).rejects.toMatchObject({ constraint: "config_turnos_info_check" });
    await expect(
      env.q("update config_turnos set info = to_jsonb(repeat('x', 70000)) where negocio_id = $1", [
        t.negocioId,
      ]),
    ).rejects.toMatchObject({ constraint: "config_turnos_info_check" });
  });

  it("una info corrupta en la base (editada a mano) falla con error_base, sin filtrar detalles", async () => {
    const t = await env.crearTenant();
    await aplicar(t, configVacia());
    await env.q(`update config_turnos set info = '{"direccion": 5}'::jsonb where negocio_id = $1`, [
      t.negocioId,
    ]);
    const error = await leerConfig(env.appDb, ctxOwner(t)).catch((e) => e);
    expect(error).toMatchObject({ codigo: "error_base" });
    expect(String((error as Error).message)).not.toMatch(/direccion|jsonb|config_turnos/);
  });
});

describe("migración 0015: upgrade con datos", () => {
  const adminUrl = getDatabaseUrl();
  const bases: string[] = [];
  const carpetas: string[] = [];
  let adminPool: Pool;
  beforeAll(() => {
    adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  });
  afterAll(async () => {
    for (const b of bases) await adminPool.query(`drop database if exists "${b}" with (force)`);
    await adminPool.end();
    for (const c of carpetas) rmSync(c, { recursive: true, force: true });
  });

  it("una base en la 0014 con config guardada sube a la 0015 y lee la misma config, sin info", async () => {
    const nombre = `turnia_test_${randomUUID().replace(/-/g, "")}`;
    bases.push(nombre);
    await adminPool.query(`create database "${nombre}"`);
    const u = new URL(adminUrl);
    u.pathname = `/${nombre}`;
    const pool = tolerateForcedTermination(new Pool({ connectionString: u.toString() }));
    try {
      const carpeta = mkdtempSync(path.join(tmpdir(), "turnia-mig-"));
      carpetas.push(carpeta);
      cpSync(drizzleFolder, carpeta, { recursive: true });
      const journalPath = path.join(carpeta, "meta/_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: { tag: string }[];
      };
      const completo = JSON.stringify(journal);
      journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) < 15);
      writeFileSync(journalPath, JSON.stringify(journal));
      await migrate(drizzle(pool, { schema }), { migrationsFolder: carpeta });
      expect(
        (
          await pool.query(
            "select 1 from information_schema.columns where table_name = 'config_turnos' and column_name = 'info'",
          )
        ).rowCount,
      ).toBe(0);

      const negocio = randomUUID();
      await pool.query("insert into negocio (id, nombre, rubro) values ($1, 'N', 'x')", [negocio]);
      await pool.query(
        "insert into config_turnos (negocio_id, atiende_feriados, sena_tipo, sena_valor) values ($1, true, 'fija', 1500)",
        [negocio],
      );
      await pool.query(
        "insert into servicio (negocio_id, clave, nombre, duracion_min, precio) values ($1, 'corte', 'Corte', 30, 5000)",
        [negocio],
      );

      writeFileSync(journalPath, completo);
      await migrate(drizzle(pool, { schema }), { migrationsFolder: carpeta });

      const [fila] = (
        await pool.query(
          "select info, atiende_feriados, sena_valor from config_turnos where negocio_id = $1",
          [negocio],
        )
      ).rows;
      expect(fila).toEqual({ info: null, atiende_feriados: true, sena_valor: 1500 });
      const [serv] = (
        await pool.query("select clave, precio from servicio where negocio_id = $1", [negocio])
      ).rows;
      expect(serv).toEqual({ clave: "corte", precio: 5000 });
    } finally {
      await pool.end();
    }
  });
});
