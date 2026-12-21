import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import { aplicarConfig, leerConfig } from "./config.js";
import { consultarDisponibilidad } from "./reservas.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

// Migration 0011 (claves, horarios_propios, dias_franco) applied on top of data created at 0010.

const drizzleFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();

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

let adminPool: Pool;
const bases: string[] = [];
const roles: string[] = [];
const carpetas: string[] = [];

beforeAll(() => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
});

afterAll(async () => {
  for (const b of bases) await adminPool.query(`drop database if exists "${b}" with (force)`);
  for (const r of roles) await adminPool.query(`drop role if exists "${r}"`);
  await adminPool.end();
  for (const c of carpetas) rmSync(c, { recursive: true, force: true });
});

/** A copy of the migrations folder whose journal can hide 0011 (and any later migration) until `publicar0011()`. */
function carpetaMigraciones() {
  const carpeta = mkdtempSync(path.join(tmpdir(), "turnia-mig-"));
  carpetas.push(carpeta);
  cpSync(drizzleFolder, carpeta, { recursive: true });
  const journalPath = path.join(carpeta, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  const completo = JSON.stringify(journal);
  journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) < 11);
  writeFileSync(journalPath, JSON.stringify(journal));
  return { carpeta, publicar0011: () => writeFileSync(journalPath, completo) };
}

/** A fresh database migrated up to 0010 (superuser pool). */
async function baseEn0010() {
  const nombre = `turnia_test_${randomUUID().replace(/-/g, "")}`;
  bases.push(nombre);
  await adminPool.query(`create database "${nombre}"`);
  const pool = tolerateForcedTermination(
    new Pool({ connectionString: withDatabase(adminUrl, nombre) }),
  );
  const m = carpetaMigraciones();
  await migrate(drizzle(pool, { schema }), { migrationsFolder: m.carpeta });
  return { nombre, pool, ...m };
}

async function crearRol(pool: Pool, prefijo: string, password: string, opciones = "nosuperuser") {
  const rol = `${prefijo}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  roles.push(rol);
  await pool.query(`create role "${rol}" login password '${password}' ${opciones}`);
  return rol;
}

const forzado = async (pool: Pool) =>
  (
    await pool.query(
      `select relname, relforcerowsecurity as f from pg_class
       where relname in ('servicio','profesional','franja_horaria') order by 1`,
    )
  ).rows
    .map((r: { relname: string; f: boolean }) => `${r.relname}=${r.f}`)
    .join(",");

describe("migración 0011 sobre datos de la 0010", () => {
  it("un profesional con franjas propias conserva sus horarios y un aplicar no relacionado no los borra", async () => {
    const { nombre, pool, carpeta, publicar0011 } = await baseEn0010();
    const password = randomBytes(12).toString("hex");
    const rolApp = await crearRol(pool, "mig_app", password);
    await pool.query(`grant turnia_app to "${rolApp}"`);
    const app = tolerateForcedTermination(
      new Pool({
        connectionString: withCredentials(withDatabase(adminUrl, nombre), rolApp, password),
      }),
    );
    try {
      const owner = randomUUID();
      const negocio = randomUUID();
      await pool.query("insert into usuario (id, email) values ($1, $2)", [
        owner,
        `o${owner}@t.test`,
      ]);
      await pool.query("insert into negocio (id, nombre, rubro) values ($1, 'N', 'x')", [negocio]);
      await pool.query(
        "insert into membresia (usuario_id, negocio_id, rol) values ($1, $2, 'owner')",
        [owner, negocio],
      );
      const servicio = (
        await pool.query(
          "insert into servicio (negocio_id, nombre, duracion_min, precio) values ($1, 'Corte', 30, 7000) returning id",
          [negocio],
        )
      ).rows[0].id as string;
      const conPropias = (
        await pool.query(
          "insert into profesional (negocio_id, nombre) values ($1, 'Ana') returning id",
          [negocio],
        )
      ).rows[0].id as string;
      const sinPropias = (
        await pool.query(
          "insert into profesional (negocio_id, nombre) values ($1, 'Beto') returning id",
          [negocio],
        )
      ).rows[0].id as string;
      for (const p of [conPropias, sinPropias]) {
        await pool.query(
          "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
          [negocio, p, servicio],
        );
      }
      for (let d = 1; d <= 5; d++) {
        await pool.query(
          "insert into franja_horaria (negocio_id, dia_semana, desde, hasta) values ($1, $2, '09:00', '20:00')",
          [negocio, d],
        );
      }
      await pool.query(
        "insert into franja_horaria (negocio_id, profesional_id, dia_semana, desde, hasta) values ($1, $2, 1, '14:00', '16:00')",
        [negocio, conPropias],
      );

      publicar0011();
      await migrate(drizzle(pool, { schema }), { migrationsFolder: carpeta });
      expect(await forzado(pool)).toBe("franja_horaria=true,profesional=true,servicio=true");

      const db = drizzle(app, { schema });
      const ctx = { usuarioId: owner, negocioId: negocio };
      const lunes = async (profesionalId: string) =>
        (
          await consultarDisponibilidad(db, ctx, {
            servicioId: servicio,
            profesionalId,
            desde: "2030-01-07",
            hasta: "2030-01-07",
            ahora: new Date("2030-01-01T00:00:00Z"),
          })
        ).map((s) => JSON.stringify(s));
      const antesAna = await lunes(conPropias);
      const antesBeto = await lunes(sinPropias);
      expect(antesAna.length).toBeGreaterThan(0);
      expect(antesAna.length).toBeLessThan(antesBeto.length);

      const leida = await leerConfig(db, ctx);
      const ana = leida.config.profesionales.find((p) => p.clave === "ana");
      const beto = leida.config.profesionales.find((p) => p.clave === "beto");
      expect(ana?.horarios).toEqual({ lun: [{ desde: "14:00", hasta: "16:00" }] });
      expect(beto?.horarios).toBeUndefined();

      // Unrelated change: the price only.
      const propuesta = structuredClone(leida.config);
      (propuesta.servicios[0] as { precio: number }).precio = 7100;
      const res = await aplicarConfig(db, ctx, { propuesta, versionEsperada: leida.version });
      expect(res.cambios.map((c) => c.texto)).toEqual([
        "Servicio «Corte»: precio de $7.000 a $7.100",
      ]);
      const propias = await pool.query(
        "select count(*)::int as c from franja_horaria where profesional_id = $1",
        [conPropias],
      );
      expect(propias.rows[0].c).toBe(1);
      expect(await lunes(conPropias)).toEqual(antesAna);
      expect(await lunes(sinPropias)).toEqual(antesBeto);
    } finally {
      await app.end();
      await pool.query(`revoke turnia_app from "${rolApp}"`);
      await pool.end();
    }
  }, 60_000);

  it("un migrador dueño de las tablas (no superusuario) rellena igual y restablece FORCE", async () => {
    const { nombre, pool, carpeta, publicar0011 } = await baseEn0010();
    const password = randomBytes(12).toString("hex");
    const migrador = await crearRol(pool, "mig_dueno", password);
    await pool.query(`
      do $$ declare r record; begin
        for r in select schemaname, tablename from pg_tables where schemaname in ('public', 'drizzle') loop
          execute format('alter table %I.%I owner to %I', r.schemaname, r.tablename, '${migrador}');
        end loop;
      end $$`);
    // 0012 recrea el enum turno_estado, reemplaza turno_validar() y otorga EXECUTE sobre los helpers
    // de RLS: un migrador real es dueño de todo lo que creó, no solo de las tablas.
    await pool.query(`
      do $$ declare r record; begin
        for r in select t.typname from pg_type t join pg_namespace n on n.oid = t.typnamespace
                 where n.nspname = 'public' and t.typtype = 'e' loop
          execute format('alter type public.%I owner to %I', r.typname, '${migrador}');
        end loop;
        alter function public.turno_validar() owner to "${migrador}";
        alter function public.app_setting_uuid(text) owner to "${migrador}";
        alter function public.es_miembro(uuid) owner to "${migrador}";
        alter function public.es_owner(uuid) owner to "${migrador}";
      end $$`);
    await pool.query(
      `grant create on database "${nombre}" to "${migrador}";
       grant all on schema public to "${migrador}"; grant all on schema drizzle to "${migrador}";
       alter sequence drizzle.__drizzle_migrations_id_seq owner to "${migrador}"`,
    );
    const negocio = randomUUID();
    await pool.query("insert into negocio (id, nombre, rubro) values ($1, 'N', 'x')", [negocio]);
    await pool.query(
      "insert into servicio (negocio_id, nombre, duracion_min, precio) values ($1, 'Corte', 30, 1), ($1, 'Corte', 30, 1)",
      [negocio],
    );
    const profesional = (
      await pool.query(
        "insert into profesional (negocio_id, nombre) values ($1, 'Ana') returning id",
        [negocio],
      )
    ).rows[0].id as string;
    await pool.query(
      "insert into franja_horaria (negocio_id, profesional_id, dia_semana, desde, hasta) values ($1, $2, 1, '14:00', '16:00')",
      [negocio, profesional],
    );
    publicar0011();
    const mp = tolerateForcedTermination(
      new Pool({
        connectionString: withCredentials(withDatabase(adminUrl, nombre), migrador, password),
      }),
    );
    try {
      await migrate(drizzle(mp, { schema }), { migrationsFolder: carpeta });
    } finally {
      await mp.end();
    }
    expect(await forzado(pool)).toBe("franja_horaria=true,profesional=true,servicio=true");
    const claves = (await pool.query("select clave from servicio order by clave")).rows.map(
      (r: { clave: string }) => r.clave,
    );
    expect(claves).toHaveLength(2);
    expect(claves[0]).toBe("corte");
    expect(
      (await pool.query("select horarios_propios from profesional where id = $1", [profesional]))
        .rows[0].horarios_propios,
    ).toBe(true);
    await pool.end();
  }, 60_000);

  it("un migrador que no es dueño falla de forma atómica y FORCE queda intacto", async () => {
    const { nombre, pool, carpeta, publicar0011 } = await baseEn0010();
    const password = randomBytes(12).toString("hex");
    const migrador = await crearRol(pool, "mig_ajeno", password);
    await pool.query(
      `grant all on all tables in schema public to "${migrador}"; grant all on schema public to "${migrador}";
       grant all on schema drizzle to "${migrador}"; grant all on all tables in schema drizzle to "${migrador}";
       grant all on all sequences in schema drizzle to "${migrador}"`,
    );
    const aplicadasAntes = (
      await pool.query("select count(*)::int as c from drizzle.__drizzle_migrations")
    ).rows[0].c;
    publicar0011();
    const mp = tolerateForcedTermination(
      new Pool({
        connectionString: withCredentials(withDatabase(adminUrl, nombre), migrador, password),
      }),
    );
    try {
      await expect(
        migrate(drizzle(mp, { schema }), { migrationsFolder: carpeta }),
      ).rejects.toThrow();
    } finally {
      await mp.end();
    }
    expect(await forzado(pool)).toBe("franja_horaria=true,profesional=true,servicio=true");
    const columnas = await pool.query(
      `select count(*)::int as c from information_schema.columns
       where table_name in ('servicio','profesional') and column_name in ('clave','horarios_propios','dias_franco')`,
    );
    expect(columnas.rows[0].c).toBe(0);
    expect(
      (await pool.query("select count(*)::int as c from drizzle.__drizzle_migrations")).rows[0].c,
    ).toBe(aplicadasAntes);
    await pool.end();
  }, 60_000);

  it("las claves se normalizan sin tildes ni diacríticos del español y del portugués", async () => {
    const { pool, carpeta, publicar0011 } = await baseEn0010();
    const negocio = randomUUID();
    await pool.query("insert into negocio (id, nombre, rubro) values ($1, 'N', 'x')", [negocio]);
    const nombres = [
      "Peluquería Çã",
      "Corte ÁÉÍÓÚ Ü Ñ",
      "ação õ â ê ô à è ì ò ù",
      "日本語",
      "  -- ",
    ];
    for (const [i, n] of nombres.entries()) {
      await pool.query(
        "insert into servicio (negocio_id, nombre, duracion_min, precio, created_at) values ($1, $2, 30, 1, now() + ($3 || ' minutes')::interval)",
        [negocio, n, String(i)],
      );
    }
    publicar0011();
    await migrate(drizzle(pool, { schema }), { migrationsFolder: carpeta });
    const filas = (
      await pool.query("select clave from servicio where negocio_id = $1 order by created_at", [
        negocio,
      ])
    ).rows.map((r: { clave: string }) => r.clave);
    expect(filas[0]).toBe("peluqueria-ca");
    expect(filas[1]).toBe("corte-aeiou-u-n");
    expect(filas[2]).toBe("acao-o-a-e-o-a-e-i-o-u");
    expect(filas[3]).toBe("servicio");
    expect(filas[4]).toMatch(/^servicio-[0-9a-f]{8}$/);
    await pool.end();
  }, 60_000);
});
