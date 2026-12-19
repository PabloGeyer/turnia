import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;

let adminPool: Pool;
let dbPool: Pool;

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
  const url = new URL(adminUrl);
  url.pathname = `/${testDbName}`;
  dbPool = tolerateForcedTermination(new Pool({ connectionString: url.toString() }));
  await migrate(drizzle(dbPool, { schema }), { migrationsFolder });
}, 30_000);

afterAll(async () => {
  await dbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

async function feriado(fecha: string) {
  const { rows } = await dbPool.query<{ nombre: string; tipo: string }>(
    "select nombre, tipo from feriado where fecha = $1",
    [fecha],
  );
  return rows[0];
}

async function contar(anio: number, tipo: string): Promise<number> {
  const { rows } = await dbPool.query<{ n: number }>(
    "select count(*)::int as n from feriado where extract(year from fecha) = $1 and tipo = $2",
    [anio, tipo],
  );
  return rows[0]?.n ?? 0;
}

describe("feriados nacionales de Argentina cargados por migración", () => {
  it("2026: 17 feriados nacionales y 3 puentes", async () => {
    expect(await contar(2026, "nacional")).toBe(17);
    expect(await contar(2026, "puente")).toBe(3);
  });

  it("2027: 16 feriados nacionales (provisorio, sin puentes decretados)", async () => {
    expect(await contar(2027, "nacional")).toBe(16);
    expect(await contar(2027, "puente")).toBe(0);
  });

  it("guarda la fecha efectiva de los trasladables y marca los puentes", async () => {
    expect(await feriado("2026-05-25")).toEqual({
      nombre: "Día de la Revolución de Mayo",
      tipo: "nacional",
    });
    expect(await feriado("2026-06-15")).toEqual({
      nombre: "Paso a la Inmortalidad del General Martín Güemes (17/6)",
      tipo: "nacional",
    });
    expect(await feriado("2026-03-23")).toEqual({
      nombre: "Puente turístico no laborable",
      tipo: "puente",
    });
    expect(await feriado("2027-12-25")).toEqual({ nombre: "Navidad", tipo: "nacional" });
    expect(await feriado("2026-06-17")).toBeUndefined();
  });
});
