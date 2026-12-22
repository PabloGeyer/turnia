import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { getDatabaseUrl, schema } from "@turnia/db";
import { tolerateForcedTermination } from "@turnia/db/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

/**
 * Base de datos de prueba aislada para los tests de integración de la web: una base nueva y
 * migrada, un rol de login con `turnia_app` (como en producción: con RLS) y dos negocios con
 * un dueño y un integrante del equipo en el primero.
 */
export interface BasePrueba {
  /** Conexión de la app (rol `turnia_app`, con RLS). */
  db: ReturnType<typeof drizzle<typeof schema>>;
  /** Superusuario de la base de prueba: solo para sembrar y para inspeccionar. */
  admin: Pool;
  owner: string;
  staff: string;
  otro: string;
  negocio: string;
  negocio2: string;
  cerrar(): Promise<void>;
}

const migrationsFolder = path.join(process.cwd(), "../../packages/db/drizzle");

function conUrl(base: string, c: { db?: string; user?: string; password?: string }) {
  const u = new URL(base);
  if (c.db) u.pathname = `/${c.db}`;
  if (c.user) u.username = c.user;
  if (c.password) u.password = c.password;
  return u.toString();
}

export async function crearBasePrueba(): Promise<BasePrueba> {
  const adminUrl = getDatabaseUrl();
  const nombreDb = `turnia_test_${randomUUID().replace(/-/g, "")}`;
  const rol = `turnia_test_login_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const clave = randomBytes(24).toString("hex");

  const adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${nombreDb}"`);
  const url = conUrl(adminUrl, { db: nombreDb });
  const admin = tolerateForcedTermination(new Pool({ connectionString: url }));
  await migrate(drizzle(admin, { schema }), { migrationsFolder });
  await admin.query(`create role "${rol}" login password '${clave}' nosuperuser`);
  await admin.query(`grant turnia_app to "${rol}"`);

  const u = await admin.query(
    `insert into usuario (email, nombre) values ('o@t.com','O'),('s@t.com','S'),('x@t.com','X') returning id, email`,
  );
  const id = (e: string) => u.rows.find((r) => r.email === e).id as string;
  const owner = id("o@t.com");
  const staff = id("s@t.com");
  const otro = id("x@t.com");
  const n = await admin.query(
    `insert into negocio (nombre, rubro) values ('N','barbería'),('M','spa') returning id, nombre`,
  );
  const negocio = n.rows.find((r) => r.nombre === "N").id as string;
  const negocio2 = n.rows.find((r) => r.nombre === "M").id as string;
  await admin.query(
    `insert into membresia (usuario_id, negocio_id, rol) values ($1,$4,'owner'),($2,$4,'staff'),($3,$5,'owner')`,
    [owner, staff, otro, negocio, negocio2],
  );
  const appPool = tolerateForcedTermination(
    new Pool({ connectionString: conUrl(url, { user: rol, password: clave }) }),
  );
  return {
    db: drizzle(appPool, { schema }),
    admin,
    owner,
    staff,
    otro,
    negocio,
    negocio2,
    async cerrar() {
      await appPool.end();
      await admin.query(`revoke turnia_app from "${rol}"`);
      await admin.query(`drop role "${rol}"`);
      await admin.end();
      await adminPool.query(`drop database if exists "${nombreDb}" with (force)`);
      await adminPool.end();
    },
  };
}
