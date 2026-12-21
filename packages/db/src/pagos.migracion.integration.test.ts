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

// Migration 0012 (pagos, pendiente_sena) applied on top of data created at 0011.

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

/** A copy of the migrations folder whose journal hides 0012 (and any later one) until `publicar0012()`. */
function carpetaMigraciones() {
  const carpeta = mkdtempSync(path.join(tmpdir(), "turnia-mig-"));
  carpetas.push(carpeta);
  cpSync(drizzleFolder, carpeta, { recursive: true });
  const journalPath = path.join(carpeta, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
  const completo = JSON.stringify(journal);
  journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) < 12);
  writeFileSync(journalPath, JSON.stringify(journal));
  return { carpeta, publicar0012: () => writeFileSync(journalPath, completo) };
}

/** A fresh database migrated up to 0011 (superuser pool). */
async function baseEn0011() {
  const nombre = `turnia_test_${randomUUID().replace(/-/g, "")}`;
  bases.push(nombre);
  await adminPool.query(`create database "${nombre}"`);
  const pool = tolerateForcedTermination(
    new Pool({ connectionString: withDatabase(adminUrl, nombre) }),
  );
  const m = carpetaMigraciones();
  await migrate(drizzle(pool, { schema }), { migrationsFolder: m.carpeta });
  return { pool, ...m };
}

const LUNES = "2030-01-07";
const hora = (h: string) => `${LUNES}T${h}:00-03:00`;

describe("migración 0012 sobre datos de la 0011", () => {
  it("los turnos reservado/cancelado/completado sobreviven, el enum gana pendiente_sena y la exclusion constraint lo cubre", async () => {
    const { pool, carpeta, publicar0012 } = await baseEn0011();
    try {
      const negocio = randomUUID();
      const owner = randomUUID();
      await pool.query("insert into usuario (id, email) values ($1, $2)", [
        owner,
        `o${owner}@t.test`,
      ]);
      await pool.query("insert into negocio (id, nombre, rubro) values ($1, 'N', 'x')", [negocio]);
      const servicio = (
        await pool.query(
          "insert into servicio (negocio_id, nombre, duracion_min, precio) values ($1, 'Corte', 30, 7000) returning id",
          [negocio],
        )
      ).rows[0].id as string;
      const profesional = (
        await pool.query(
          "insert into profesional (negocio_id, nombre) values ($1, 'Ana') returning id",
          [negocio],
        )
      ).rows[0].id as string;
      await pool.query(
        "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
        [negocio, profesional, servicio],
      );
      const insertar = (
        estado: string,
        inicio: string,
        fin: string,
        canceladoAt: string | null = null,
      ) =>
        pool.query(
          `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono,
                              inicio, fin, ocupado_hasta, precio, sena_monto, estado, cancelado_at)
           values ($1, $2, $3, 'Cecilia', '+54 9 11 5555-0000', $4, $5, $5, 7000, 3000, $6, $7)
           returning id`,
          [negocio, profesional, servicio, inicio, fin, estado, canceladoAt],
        );
      const reservado = (await insertar("reservado", hora("10:00"), hora("10:30"))).rows[0]
        .id as string;
      const cancelado = (await insertar("cancelado", hora("10:00"), hora("10:30"), hora("08:00")))
        .rows[0].id as string;
      const completado = (await insertar("completado", hora("11:00"), hora("11:30"))).rows[0]
        .id as string;

      publicar0012();
      await migrate(drizzle(pool, { schema }), { migrationsFolder: carpeta });

      // Rows survive with their estado (the column type was recreated).
      const filas = await pool.query(
        "select id, estado::text as estado, vence_at, cliente_telefono from turno order by inicio, estado",
      );
      expect(Object.fromEntries(filas.rows.map((r) => [r.id, r.estado]))).toEqual({
        [reservado]: "reservado",
        [cancelado]: "cancelado",
        [completado]: "completado",
      });
      expect(filas.rows.every((r) => r.vence_at === null)).toBe(true);
      expect(filas.rows.every((r) => r.cliente_telefono === "+54 9 11 5555-0000")).toBe(true);

      // The enum has the new value, the default is still 'reservado'.
      const enumValores = await pool.query(
        "select unnest(enum_range(null::turno_estado))::text as v",
      );
      expect(enumValores.rows.map((r) => r.v)).toEqual([
        "pendiente_sena",
        "reservado",
        "cancelado",
        "completado",
        "ausente",
      ]);
      const [defecto] = (
        await pool.query(
          "select column_default from information_schema.columns where table_name = 'turno' and column_name = 'estado'",
        )
      ).rows;
      expect(defecto.column_default).toContain("reservado");

      // The exclusion constraint covers pendiente_sena: overlapping a reservado is rejected…
      const pendiente = (hora_i: string, hora_f: string) =>
        pool.query(
          `insert into turno (negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono,
                              inicio, fin, ocupado_hasta, precio, sena_monto, estado, vence_at)
           values ($1, $2, $3, 'Cecilia', '+54 9 11 5555-0000', $4, $5, $5, 7000, 3000, 'pendiente_sena', now() + interval '30 minutes')`,
          [negocio, profesional, servicio, hora_i, hora_f],
        );
      await expect(pendiente(hora("10:00"), hora("10:30"))).rejects.toMatchObject({
        code: "23P01",
        constraint: "turno_sin_doble_reserva",
      });
      // …and so is a second pendiente_sena on the same horario; a cancelled one never blocked.
      await pendiente(hora("12:00"), hora("12:30"));
      await expect(pendiente(hora("12:00"), hora("12:30"))).rejects.toMatchObject({
        code: "23P01",
      });
      await expect(pendiente(hora("11:00"), hora("11:30"))).rejects.toMatchObject({
        code: "23P01",
      });

      // The schema changes of 0012 are there (one pago vigente per turno, retry counter).
      const indice = await pool.query(
        "select indexdef from pg_indexes where indexname = 'pago_turno_vigente_unique'",
      );
      expect(indice.rows).toHaveLength(1);
      const columna = await pool.query(
        "select 1 from information_schema.columns where table_name = 'pago' and column_name = 'reembolso_intentos'",
      );
      expect(columna.rows).toHaveLength(1);
    } finally {
      await pool.end();
    }
  });
});
