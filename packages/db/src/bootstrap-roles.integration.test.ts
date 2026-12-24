import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

/*
 * scripts/bootstrap-roles.sql against a scratch database (`wrk_boot_<uuid>`, dropped at the end together with
 * its `wrk_<suffix>_*` logins): bootstrap (twice) -> migrate as the migrator login -> role properties.
 * Needs the `psql` client >= 15 (\getenv); present on GitHub's ubuntu runners. Without it the suite is
 * skipped, loudly, instead of passing silently.
 */

const scriptPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/bootstrap-roles.sql",
);
const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");

function psqlMajor(): number | null {
  const r = spawnSync("psql", ["--version"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const m = /(\d+)(?:\.\d+)*/.exec(r.stdout);
  return m ? Number(m[1]) : null;
}
const major = psqlMajor();
const hayPsql = major !== null && major >= 15;
if (!hayPsql) {
  console.warn("bootstrap-roles.integration.test: psql >= 15 no está disponible; suite OMITIDA");
}

const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
const dbName = `wrk_boot_${suffix}`;
const logins = {
  migrator: `wrk_${suffix}_migrator`,
  app: `wrk_${suffix}_app`,
  auth: `wrk_${suffix}_auth`,
  worker: `wrk_${suffix}_worker`,
  bot: `wrk_${suffix}_bot`,
};
const passwords = Object.fromEntries(
  Object.keys(logins).map((k) => [k, randomBytes(18).toString("hex")]),
) as Record<keyof typeof logins, string>;

const adminUrl = new URL(getDatabaseUrl());
const withDb = (name: string, user?: string, pass?: string): string => {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  if (user) u.username = user;
  if (pass) u.password = pass;
  return u.toString();
};

function bootstrap(env: Record<string, string>) {
  const target = new URL(withDb(dbName));
  const args = [
    "-X",
    "-q",
    "-v",
    "ON_ERROR_STOP=1",
    ...Object.entries(logins).flatMap(([k, v]) => ["-v", `${k}_login=${v}`]),
    "-h",
    target.hostname,
    "-p",
    target.port || "5432",
    "-U",
    decodeURIComponent(adminUrl.username),
    "-d",
    dbName,
    "-f",
    scriptPath,
  ];
  return spawnSync("psql", args, {
    encoding: "utf8",
    env: { ...process.env, PGPASSWORD: decodeURIComponent(adminUrl.password), ...env },
  });
}

const passwordEnv = () => ({
  TURNIA_MIGRATOR_PASSWORD: passwords.migrator,
  TURNIA_APP_PASSWORD: passwords.app,
  TURNIA_AUTH_PASSWORD: passwords.auth,
  TURNIA_WORKER_PASSWORD: passwords.worker,
  TURNIA_BOT_PASSWORD: passwords.bot,
});

describe.skipIf(!hayPsql)("bootstrap-roles.sql", () => {
  let admin: Pool;
  let adminDb: Pool;
  const pools: Pool[] = [];
  const as = (k: keyof typeof logins) => {
    const p = tolerateForcedTermination(
      new Pool({ connectionString: withDb(dbName, logins[k], passwords[k]), max: 2 }),
    );
    pools.push(p);
    return p;
  };

  beforeAll(async () => {
    admin = tolerateForcedTermination(new Pool({ connectionString: adminUrl.toString(), max: 2 }));
    await admin.query(`create database "${dbName}"`);
    adminDb = tolerateForcedTermination(new Pool({ connectionString: withDb(dbName), max: 2 }));
  });

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => {});
    await adminDb?.end().catch(() => {});
    await admin.query(`drop database if exists "${dbName}" with (force)`);
    for (const l of Object.values(logins)) await admin.query(`drop role if exists "${l}"`);
    await admin.end();
  });

  it("without all five passwords it fails (exit != 0) and creates nothing", async () => {
    const r = bootstrap({ ...passwordEnv(), TURNIA_BOT_PASSWORD: "" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Faltan passwords");
    const { rows } = await admin.query("select 1 from pg_roles where rolname = any($1)", [
      Object.values(logins),
    ]);
    expect(rows).toHaveLength(0);
  });

  it("runs twice (idempotent), then the migrator migrates the whole chain", async () => {
    for (let i = 0; i < 2; i++) {
      const r = bootstrap(passwordEnv());
      expect(r.stderr.replace(/NOTICE:.*\n/g, "")).not.toMatch(/ERROR/);
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain(passwords.app);
    }
    const mig = tolerateForcedTermination(
      new Pool({ connectionString: withDb(dbName, logins.migrator, passwords.migrator) }),
    );
    try {
      await migrate(drizzle(mig, { schema }), { migrationsFolder });
    } finally {
      await mig.end();
    }
  });

  it("migrator owns every table, enum type and function, and created btree_gist", async () => {
    const q = async (sql: string) => (await adminDb.query(sql, [logins.migrator])).rows;
    expect(
      await q(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname in ('public', 'drizzle') and c.relkind in ('r', 'p', 'S')
                  and pg_get_userbyid(c.relowner) <> $1`),
    ).toEqual([]);
    expect(
      await q(`select t.typname from pg_type t join pg_namespace n on n.oid = t.typnamespace
                where n.nspname = 'public' and t.typtype = 'e' and pg_get_userbyid(t.typowner) <> $1`),
    ).toEqual([]);
    expect(
      await q(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public' and pg_get_userbyid(p.proowner) <> $1
                  -- functions of a trusted extension belong to the bootstrap superuser by design
                  and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`),
    ).toEqual([]);
    expect(
      await q(
        `select extname from pg_extension where extname = 'btree_gist' and pg_get_userbyid(extowner) = $1`,
      ),
    ).toEqual([{ extname: "btree_gist" }]);
  });

  it("runtime logins are not superuser / BYPASSRLS / CREATEROLE; the migrator is not superuser", async () => {
    const { rows } = await admin.query(
      `select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
         from pg_roles where rolname = any($1) order by rolname`,
      [[...Object.values(logins), "turnia_app", "turnia_auth", "turnia_worker"]],
    );
    const byName = Object.fromEntries(rows.map((r) => [r.rolname, r]));
    for (const k of ["app", "auth", "worker", "bot"] as const) {
      expect(byName[logins[k]], k).toMatchObject({
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolcanlogin: true,
      });
    }
    for (const g of ["turnia_app", "turnia_auth", "turnia_worker"]) {
      expect(byName[g]).toMatchObject({ rolsuper: false, rolbypassrls: false, rolcanlogin: false });
    }
    expect(byName[logins.migrator]).toMatchObject({
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolcanlogin: true,
    });
  });

  it("each login is a member of exactly its group role", async () => {
    const expected: Record<keyof typeof logins, string[]> = {
      migrator: [],
      app: ["turnia_app"],
      auth: ["turnia_auth"],
      worker: ["turnia_worker"],
      bot: ["turnia_app"],
    };
    for (const [k, grupos] of Object.entries(expected)) {
      const { rows } = await admin.query(
        `select g.rolname from pg_auth_members m
           join pg_roles g on g.oid = m.roleid join pg_roles u on u.oid = m.member
          where u.rolname = $1 and g.rolname like 'turnia\\_%' order by g.rolname`,
        [logins[k as keyof typeof logins]],
      );
      expect(
        rows.map((r) => r.rolname),
        k,
      ).toEqual(grupos);
    }
  });

  it("TEMPORARY is revoked from PUBLIC: no runtime login can create temp tables or objects in public", async () => {
    const { rows } = await admin.query(
      `select has_database_privilege($1, $2, 'TEMPORARY') as app_temp,
              has_database_privilege($1, $2, 'CREATE') as app_create,
              has_schema_privilege($1, 'public', 'CREATE') as app_schema_create,
              has_database_privilege($3, $2, 'CREATE') as migrator_create`,
      [logins.app, dbName, logins.migrator],
    );
    expect(rows[0]).toEqual({
      app_temp: false,
      app_create: false,
      app_schema_create: false,
      migrator_create: true,
    });
    for (const k of ["app", "auth", "worker", "bot"] as const) {
      const p = as(k);
      await expect(p.query("create temp table t (x int)")).rejects.toMatchObject({ code: "42501" });
      await expect(p.query("create table public.t (x int)")).rejects.toMatchObject({
        code: "42501",
      });
    }
  });

  it("runtime logins connect and keep their group privileges (the bot as turnia_app, the worker as turnia_worker)", async () => {
    for (const k of ["app", "auth", "worker", "bot"] as const) {
      const { rows } = await as(k).query(
        "select current_user as u, (select count(*)::int from pg_class) as n",
      );
      expect(rows[0].u).toBe(logins[k]);
    }
    await expect(as("app").query("select * from webhook_evento")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(as("worker").query("select count(*) from webhook_evento")).resolves.toBeDefined();
    await expect(as("auth").query("select count(*) from session")).resolves.toBeDefined();
  });
});
