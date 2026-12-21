import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

// Migration 0013 moves the post-merge changes of 0012 (T6) into a NEW migration: 0012 was already
// published (merged to main), so a database that applied it must reach the final schema by upgrading.
// A DB upgraded 0012 -> 0013 (with data) must be catalog-identical to a fresh 0000 -> 0013.

const drizzleFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();

function withDatabase(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

let adminPool: Pool;
const bases: string[] = [];
const carpetas: string[] = [];

beforeAll(() => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
});

afterAll(async () => {
  for (const b of bases) await adminPool.query(`drop database if exists "${b}" with (force)`);
  await adminPool.end();
  for (const c of carpetas) rmSync(c, { recursive: true, force: true });
});

/** A copy of the migrations folder whose journal hides 0013 (and any later one) until `publicar0013()`. */
function carpetaMigraciones() {
  const carpeta = mkdtempSync(path.join(tmpdir(), "turnia-mig-"));
  carpetas.push(carpeta);
  cpSync(drizzleFolder, carpeta, { recursive: true });
  const journalPath = path.join(carpeta, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  const completo = JSON.stringify(journal);
  journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) < 13);
  writeFileSync(journalPath, JSON.stringify(journal));
  return { carpeta, publicar0013: () => writeFileSync(journalPath, completo) };
}

async function nuevaBase() {
  const nombre = `turnia_test_${randomUUID().replace(/-/g, "")}`;
  bases.push(nombre);
  await adminPool.query(`create database "${nombre}"`);
  return tolerateForcedTermination(new Pool({ connectionString: withDatabase(adminUrl, nombre) }));
}

/** Everything that defines the final schema, in a stable order (no OIDs, no column positions). */
async function catalogo(pool: Pool) {
  const q = async (sql: string) => (await pool.query(sql)).rows;
  return {
    columnas: await q(`
      select table_name, column_name, data_type, udt_name, is_nullable, column_default,
             character_maximum_length, is_generated, generation_expression
      from information_schema.columns where table_schema = 'public'
      order by table_name, column_name`),
    constraints: await q(`
      select conrelid::regclass::text as tabla, conname, contype, pg_get_constraintdef(oid) as def,
             condeferrable, condeferred, convalidated
      from pg_constraint where connamespace = 'public'::regnamespace
      order by 1, 2`),
    indices: await q(
      "select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2",
    ),
    politicas: await q(`
      select tablename, policyname, permissive, roles, cmd, qual, with_check
      from pg_policies where schemaname = 'public' order by 1, 2`),
    rls: await q(`
      select relname, relrowsecurity, relforcerowsecurity from pg_class
      where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1`),
    grantsTabla: await q(`
      select c.relname, a.grantee::regrole::text as grantee, a.privilege_type, a.is_grantable
      from pg_class c, lateral aclexplode(c.relacl) a
      where c.relnamespace = 'public'::regnamespace and a.grantee <> 0
      order by 1, 2, 3`),
    grantsColumna: await q(`
      select c.relname, t.attname, a.grantee::regrole::text as grantee, a.privilege_type
      from pg_class c
      join pg_attribute t on t.attrelid = c.oid and t.attacl is not null,
      lateral aclexplode(t.attacl) a
      where c.relnamespace = 'public'::regnamespace and a.grantee <> 0
      order by 1, 2, 3, 4`),
    funciones: await q(`
      select p.proname, pg_get_function_identity_arguments(p.oid) as args, p.prosecdef, p.provolatile,
             p.proconfig, md5(p.prosrc) as src, p.proacl::text as acl, l.lanname
      from pg_proc p join pg_language l on l.oid = p.prolang
      where p.pronamespace = 'public'::regnamespace order by 1, 2`),
    triggers: await q(`
      select tgrelid::regclass::text as tabla, tgname, pg_get_triggerdef(oid) as def, tgenabled
      from pg_trigger where not tgisinternal order by 1, 2`),
    enums: await q(`
      select t.typname, e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid
      order by t.typname, e.enumsortorder`),
  };
}

describe("migración 0013: cambios posteriores a la 0012 publicada", () => {
  it("migrar 0012 -> 0013 con datos conserva los datos y deja el mismo catálogo que una base nueva", async () => {
    const fresca = await nuevaBase();
    const actualizada = await nuevaBase();
    try {
      // fresh: 0000 -> 0013
      await migrate(drizzle(fresca, { schema }), { migrationsFolder: drizzleFolder });

      // upgraded: 0000 -> 0012 (what main published), seed data, then 0013
      const m = carpetaMigraciones();
      await migrate(drizzle(actualizada, { schema }), { migrationsFolder: m.carpeta });
      const antes = await actualizada.query(
        "select 1 from information_schema.columns where table_name = 'pago' and column_name = 'link_pago'",
      );
      expect(antes.rows).toHaveLength(0);

      const negocio = randomUUID();
      const owner = randomUUID();
      await actualizada.query("insert into usuario (id, email) values ($1, $2)", [
        owner,
        `o${owner}@t.test`,
      ]);
      await actualizada.query("insert into negocio (id, nombre, rubro) values ($1, 'N', 'x')", [
        negocio,
      ]);
      const servicio = (
        await actualizada.query(
          "insert into servicio (negocio_id, nombre, duracion_min, precio) values ($1, 'Corte', 30, 7000) returning id",
          [negocio],
        )
      ).rows[0].id as string;
      const profesional = (
        await actualizada.query(
          "insert into profesional (negocio_id, nombre) values ($1, 'Ana') returning id",
          [negocio],
        )
      ).rows[0].id as string;
      await actualizada.query(
        "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
        [negocio, profesional, servicio],
      );
      const turno = async (estado: string, inicio: string, fin: string) =>
        (
          await actualizada.query(
            `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono,
                                inicio, fin, ocupado_hasta, precio, sena_monto, estado, vence_at)
             values ($1, $2, $3, 'Cecilia', '+54 9 11 5555-0000', $4, $5, $5, 7000, 3000, $6::turno_estado,
                     case when $6::text = 'pendiente_sena' then now() + interval '30 minutes' end)
             returning id`,
            [negocio, profesional, servicio, inicio, fin, estado],
          )
        ).rows[0].id as string;
      const t1 = await turno(
        "pendiente_sena",
        "2030-01-07T10:00:00-03:00",
        "2030-01-07T10:30:00-03:00",
      );
      const t2 = await turno(
        "pendiente_sena",
        "2030-01-07T11:00:00-03:00",
        "2030-01-07T11:30:00-03:00",
      );
      const p1 = (
        await actualizada.query(
          "insert into pago (negocio_id, turno_id, monto) values ($1, $2, 3000) returning id",
          [negocio, t1],
        )
      ).rows[0].id as string;
      await actualizada.query("update pago set preferencia_id = 'pref-1' where id = $1", [p1]);
      const p2 = (
        await actualizada.query(
          "insert into pago (negocio_id, turno_id, monto) values ($1, $2, 3000) returning id",
          [negocio, t2],
        )
      ).rows[0].id as string;
      await actualizada.query(
        "update pago set estado = 'aprobado', mp_payment_id = 'mp-1', aprobado_at = now() where id = $1",
        [p2],
      );
      await actualizada.query(
        "update turno set estado = 'reservado', vence_at = null where id = $1",
        [t2],
      );
      await actualizada.query(
        `insert into webhook_evento (proveedor, evento_id, procesado_at, resultado) values
           ('mercadopago', 'ev-ok', now(), 'aprobado'),
           ('mercadopago', 'ev-pend', null, null),
           ('mercadopago', 'ev-agotado', now(), 'reintentos_agotados')`,
      );

      m.publicar0013();
      await migrate(drizzle(actualizada, { schema }), { migrationsFolder: m.carpeta });

      // data survives, new NOT NULL columns are backfilled
      const pagos = await actualizada.query(
        `select id, estado::text as estado, preferencia_id, mp_payment_id, monto, link_pago, link_error,
                reembolso_rechazos from pago order by monto, estado`,
      );
      expect(pagos.rows).toEqual(
        [
          {
            id: p2,
            estado: "aprobado",
            preferencia_id: null,
            mp_payment_id: "mp-1",
            monto: 3000,
            link_pago: null,
            link_error: null,
            reembolso_rechazos: 0,
          },
          {
            id: p1,
            estado: "pendiente",
            preferencia_id: "pref-1",
            mp_payment_id: null,
            monto: 3000,
            link_pago: null,
            link_error: null,
            reembolso_rechazos: 0,
          },
        ].sort((a, b) => (a.estado < b.estado ? -1 : 1)),
      );
      const turnos = await actualizada.query(
        "select estado::text as estado from turno order by estado",
      );
      expect(turnos.rows.map((r) => r.estado)).toEqual(["pendiente_sena", "reservado"]);
      const eventos = await actualizada.query(
        `select evento_id, procesado_at is not null as procesado, resultado, reproceso_intentos,
                fallido_at, payment_id, mp_user_id, abandonado_at
         from webhook_evento order by evento_id`,
      );
      expect(eventos.rows).toEqual([
        {
          evento_id: "ev-agotado",
          procesado: true,
          resultado: "reintentos_agotados",
          reproceso_intentos: 0,
          fallido_at: null,
          payment_id: null,
          mp_user_id: null,
          abandonado_at: null,
        },
        {
          evento_id: "ev-ok",
          procesado: true,
          resultado: "aprobado",
          reproceso_intentos: 0,
          fallido_at: null,
          payment_id: null,
          mp_user_id: null,
          abandonado_at: null,
        },
        {
          evento_id: "ev-pend",
          procesado: false,
          resultado: null,
          reproceso_intentos: 0,
          fallido_at: null,
          payment_id: null,
          mp_user_id: null,
          abandonado_at: null,
        },
      ]);

      // the new guard and checks are live on the upgraded database
      await expect(
        actualizada.query(
          "insert into pago (negocio_id, turno_id, monto, link_pago) values ($1, $2, 3000, 'https://mp.test/x')",
          [negocio, t2],
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "pago_insert_sin_link" });
      await expect(
        actualizada.query("update pago set link_pago = 'http://x.test/' where id = $1", [p1]),
      ).rejects.toMatchObject({ code: "23514", constraint: "pago_link_check" });

      // same final schema, grants, policies and functions as a fresh database
      expect(await catalogo(actualizada)).toEqual(await catalogo(fresca));
    } finally {
      await fresca.end();
      await actualizada.end();
    }
  });
});
