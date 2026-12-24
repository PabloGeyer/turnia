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

// Migración 0019 (Fase 6 · T2): alertas_negocio, notificacion_enviada, confirmacion_turno, el índice de autocompletado y los
// grants nuevos del worker. Una base que ya estaba en la 0018 (mergeada a main) debe llegar al esquema final por UPGRADE,
// conservando sus datos, y quedar idéntica en catálogo a una base nueva 0000 -> 0019. `drizzle-kit generate` no debe encontrar diferencias.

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

/** A copy of the migrations folder whose journal hides 0019 (and any later one) until `publicar0019()`. */
function carpetaMigraciones() {
  const carpeta = mkdtempSync(path.join(tmpdir(), "turnia-mig-"));
  carpetas.push(carpeta);
  cpSync(drizzleFolder, carpeta, { recursive: true });
  const journalPath = path.join(carpeta, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  const completo = JSON.stringify(journal);
  journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) < 19);
  writeFileSync(journalPath, JSON.stringify(journal));
  return { carpeta, publicar0019: () => writeFileSync(journalPath, completo) };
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

describe("migración 0019: alertas, notificaciones y confirmaciones", () => {
  it("migrar 0018 -> 0019 con datos conserva todo, deja las tablas nuevas vacías y el mismo catálogo que una base nueva", async () => {
    const fresca = await nuevaBase();
    const actualizada = await nuevaBase();
    try {
      await migrate(drizzle(fresca, { schema }), { migrationsFolder: drizzleFolder });

      const m = carpetaMigraciones();
      await migrate(drizzle(actualizada, { schema }), { migrationsFolder: m.carpeta });
      expect(
        (await actualizada.query("select to_regclass('public.alertas_negocio') as t")).rows[0].t,
      ).toBeNull();
      expect(
        (await actualizada.query("select to_regclass('public.turno_reservado_fin_idx') as t"))
          .rows[0].t,
      ).toBeNull();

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
      await actualizada.query("insert into config_turnos (negocio_id) values ($1)", [negocio]);
      await actualizada.query(
        "insert into wa_cuenta (negocio_id, phone_number_id, waba_id, display_phone, access_token_cifrado) values ($1, '111', '222', '+54 9 11 5555-0000', 'v1:x')",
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
      const cliente = (
        await actualizada.query(
          "insert into cliente (negocio_id, telefono, nombre) values ($1, '+5491155550000', 'Cecilia') returning id",
          [negocio],
        )
      ).rows[0].id as string;
      await actualizada.query(
        "insert into conversacion (negocio_id, cliente_id, ultimo_mensaje_cliente_at) values ($1, $2, now())",
        [negocio, cliente],
      );
      const turno = async (estado: string, inicio: string, fin: string) =>
        (
          await actualizada.query(
            `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin,
                                ocupado_hasta, precio, sena_monto, estado, vence_at, cliente_id)
             values ($1, $2, $3, 'Cecilia', '+5491155550000', $4, $5, $5, 7000, 3000, $6::text::turno_estado,
                     case when $6::text = 'pendiente_sena' then now() + interval '30 minutes' end, $7)
             returning id`,
            [negocio, profesional, servicio, inicio, fin, estado, cliente],
          )
        ).rows[0].id as string;
      const reservado = await turno(
        "reservado",
        "2020-01-07T10:00:00-03:00",
        "2020-01-07T10:30:00-03:00",
      );
      const pendiente = await turno(
        "pendiente_sena",
        "2030-01-07T11:00:00-03:00",
        "2030-01-07T11:30:00-03:00",
      );
      const completado = await turno(
        "completado",
        "2020-01-08T10:00:00-03:00",
        "2020-01-08T10:30:00-03:00",
      );
      const turnosAntes = (await actualizada.query("select * from turno order by id")).rows;
      const clientesAntes = (await actualizada.query("select * from cliente order by id")).rows;
      const waAntes = (await actualizada.query("select * from wa_cuenta")).rows;

      m.publicar0019();
      await migrate(drizzle(actualizada, { schema }), { migrationsFolder: m.carpeta });

      // los datos existentes no cambian
      expect(
        (await actualizada.query("select * from turno order by id")).rows.map(
          ({ cancelado_por, cancelado_estado_previo, ...r }) => r,
        ),
      ).toEqual(turnosAntes);
      expect((await actualizada.query("select * from cliente order by id")).rows).toEqual(
        clientesAntes,
      );
      expect((await actualizada.query("select * from wa_cuenta")).rows).toEqual(waAntes);
      for (const tabla of ["alertas_negocio", "notificacion_enviada", "confirmacion_turno"]) {
        expect((await actualizada.query(`select count(*)::int as n from ${tabla}`)).rows[0].n).toBe(
          0,
        );
      }

      // las reglas nuevas están vivas sobre los datos viejos
      await actualizada.query(
        "insert into alertas_negocio (negocio_id, celular_dueno, celular_verificado_at) values ($1, '+5491155550000', now())",
        [negocio],
      );
      await expect(
        actualizada.query("update alertas_negocio set celular_dueno = 'x'"),
      ).rejects.toMatchObject({ code: "23514", constraint: "alertas_celular_check" });
      await actualizada.query("update alertas_negocio set celular_dueno = '+5491166660000'");
      expect(
        (await actualizada.query("select celular_verificado_at from alertas_negocio")).rows,
      ).toEqual([{ celular_verificado_at: null }]);
      await actualizada.query(
        "insert into confirmacion_turno (turno_id, negocio_id) values ($1, $2)",
        [reservado, negocio],
      );
      await expect(
        actualizada.query("insert into confirmacion_turno (turno_id, negocio_id) values ($1, $2)", [
          completado,
          negocio,
        ]),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "confirmacion_turno_reservado",
      });
      await actualizada.query(
        "insert into notificacion_enviada (negocio_id, tipo, clave) values ($1, 'recordatorio', $2)",
        [negocio, reservado],
      );
      await expect(
        actualizada.query(
          "insert into notificacion_enviada (negocio_id, tipo, clave) values ($1, 'recordatorio', $2)",
          [negocio, reservado],
        ),
      ).rejects.toMatchObject({ code: "23505" });
      // las guardas anteriores siguen: confirmar la seña del pendiente sin pago aprobado se rechaza; ausente es final
      await expect(
        actualizada.query("update turno set estado = 'reservado', vence_at = null where id = $1", [
          pendiente,
        ]),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "turno_estado_transicion",
      });
      await expect(
        actualizada.query("update turno set estado = 'ausente' where id = $1", [completado]),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "turno_estado_transicion",
      });

      // mismo esquema, grants, políticas, funciones y triggers que una base nueva
      expect(await catalogo(actualizada)).toEqual(await catalogo(fresca));
    } finally {
      await fresca.end();
      await actualizada.end();
    }
  }, 60_000);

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
