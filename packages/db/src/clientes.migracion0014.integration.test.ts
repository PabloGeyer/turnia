import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

// Migración 0014 (Fase 5 · T2): clientes, conversaciones, mensajes, wa_cuenta y turno.cliente_id. Una base que ya
// estaba en la 0013 (mergeada a main) debe llegar al esquema final por UPGRADE, conservando sus datos, y quedar
// idéntica en catálogo a una base nueva 0000 -> 0014. `drizzle-kit generate` no debe encontrar diferencias.

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const drizzleFolder = path.join(pkgDir, "drizzle");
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

/** A copy of the migrations folder whose journal hides 0014 (and any later one) until `publicar0014()`. */
function carpetaMigraciones() {
  const carpeta = mkdtempSync(path.join(tmpdir(), "turnia-mig-"));
  carpetas.push(carpeta);
  cpSync(drizzleFolder, carpeta, { recursive: true });
  const journalPath = path.join(carpeta, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  const completo = JSON.stringify(journal);
  journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) < 14);
  writeFileSync(journalPath, JSON.stringify(journal));
  return { carpeta, publicar0014: () => writeFileSync(journalPath, completo) };
}

async function nuevaBase() {
  const nombre = `turnia_test_${randomUUID().replace(/-/g, "")}`;
  bases.push(nombre);
  await adminPool.query(`create database "${nombre}"`);
  return tolerateForcedTermination(new Pool({ connectionString: withDatabase(adminUrl, nombre) }));
}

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

describe("migración 0014: clientes, conversaciones, mensajes y wa_cuenta", () => {
  it("migrar 0013 -> 0014 con datos conserva todo, deja cliente_id nulo y el mismo catálogo que una base nueva", async () => {
    const fresca = await nuevaBase();
    const actualizada = await nuevaBase();
    try {
      await migrate(drizzle(fresca, { schema }), { migrationsFolder: drizzleFolder });

      const m = carpetaMigraciones();
      await migrate(drizzle(actualizada, { schema }), { migrationsFolder: m.carpeta });
      const antes = await actualizada.query("select to_regclass('public.cliente') as t");
      expect(antes.rows[0].t).toBeNull();

      const negocio = randomUUID();
      const owner = randomUUID();
      await actualizada.query("insert into usuario (id, email) values ($1, $2)", [
        owner,
        `o${owner}@t.test`,
      ]);
      await actualizada.query("insert into negocio (id, nombre, rubro) values ($1, 'N', 'x')", [
        negocio,
      ]);
      await actualizada.query(
        "insert into membresia (usuario_id, negocio_id, rol) values ($1, $2, 'owner')",
        [owner, negocio],
      );
      await actualizada.query(
        "insert into mp_cuenta (negocio_id, mp_user_id, access_token_cifrado, refresh_token_cifrado, expira_at, scope) values ($1, '1', 'a', 'r', now(), 's')",
        [negocio],
      );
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
      const t2 = await turno("reservado", "2030-01-07T11:00:00-03:00", "2030-01-07T11:30:00-03:00");
      const p1 = (
        await actualizada.query(
          "insert into pago (negocio_id, turno_id, monto) values ($1, $2, 3000) returning id",
          [negocio, t1],
        )
      ).rows[0].id as string;
      const turnosAntes = (await actualizada.query("select * from turno order by id")).rows;
      const pagosAntes = (await actualizada.query("select * from pago order by id")).rows;

      m.publicar0014();
      await migrate(drizzle(actualizada, { schema }), { migrationsFolder: m.carpeta });

      // los datos existentes no cambian; la columna nueva queda nula
      const turnosDespues = (await actualizada.query("select * from turno order by id")).rows;
      // (las columnas de migraciones posteriores, p. ej. 0020 `cancelado_*`, tampoco cuentan)
      expect(
        turnosDespues.map(({ cliente_id, cancelado_por, cancelado_estado_previo, ...r }) => r),
      ).toEqual(turnosAntes);
      expect(turnosDespues.every((r) => r.cliente_id === null)).toBe(true);
      expect((await actualizada.query("select * from pago order by id")).rows).toEqual(pagosAntes);
      expect((await actualizada.query("select count(*)::int as n from mp_cuenta")).rows[0].n).toBe(
        1,
      );
      for (const tabla of ["cliente", "conversacion", "mensaje", "wa_cuenta"]) {
        expect((await actualizada.query(`select count(*)::int as n from ${tabla}`)).rows[0].n).toBe(
          0,
        );
      }

      // las reglas nuevas están vivas sobre los datos viejos
      const cliente = (
        await actualizada.query(
          "insert into cliente (negocio_id, telefono) values ($1, '+5491155550000') returning id",
          [negocio],
        )
      ).rows[0].id as string;
      await expect(
        actualizada.query("update turno set cliente_id = $2 where id = $1", [t2, cliente]),
      ).rejects.toMatchObject({ code: "23514", constraint: "turno_inmutable" });
      await expect(
        actualizada.query("update turno set cliente_nombre = 'x' where id = $1", [t2]),
      ).rejects.toMatchObject({ code: "23514", constraint: "turno_inmutable" });
      // las guardas anteriores siguen: confirmar la seña de t1 sin pago aprobado se rechaza
      await expect(
        actualizada.query("update turno set estado = 'reservado', vence_at = null where id = $1", [
          t1,
        ]),
      ).rejects.toMatchObject({ code: "23514", constraint: "turno_estado_transicion" });
      expect(p1).toBeTruthy();

      // mismo esquema, grants, políticas, funciones y triggers que una base nueva
      expect(await catalogo(actualizada)).toEqual(await catalogo(fresca));
    } finally {
      await fresca.end();
      await actualizada.end();
    }
  });

  it("drizzle-kit generate no encuentra cambios entre src/schema.ts y las migraciones (snapshot al día)", () => {
    const out = mkdtempSync(path.join(tmpdir(), "turnia-kit-"));
    carpetas.push(out);
    cpSync(drizzleFolder, out, { recursive: true });
    const config = path.join(out, "kit.config.mjs");
    writeFileSync(
      config,
      `export default { dialect: "postgresql", schema: ${JSON.stringify(path.join(pkgDir, "src/schema.ts"))}, out: ${JSON.stringify(path.relative(pkgDir, out))} };\n`,
    );
    const salida = execFileSync(
      path.join(pkgDir, "node_modules/.bin/drizzle-kit"),
      ["generate", "--config", config],
      {
        cwd: pkgDir,
        encoding: "utf8",
      },
    );
    expect(salida).toMatch(/nothing to migrate/i);
    expect(existsSync(path.join(out, "meta/_journal.json"))).toBe(true);
    expect(readdirSync(out).filter((f) => f.endsWith(".sql")).length).toBe(21);
  }, 60_000);
});
