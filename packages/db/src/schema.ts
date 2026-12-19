import { sql } from "drizzle-orm";
import {
  check,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

export const rolEnum = pgEnum("rol", ["owner", "staff"]);

export const usuario = pgTable(
  "usuario",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    email: text("email").notNull(),
    nombre: text("nombre"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    unique("usuario_email_unique").on(table.email),
    check("usuario_email_lowercase", sql`${table.email} = lower(${table.email})`),
  ],
);

export const negocio = pgTable("negocio", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  nombre: text("nombre").notNull(),
  rubro: text("rubro").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
});

export const membresia = pgTable(
  "membresia",
  {
    usuarioId: uuid("usuario_id")
      .notNull()
      .references(() => usuario.id, { onDelete: "cascade" }),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    rol: rolEnum("rol").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [primaryKey({ columns: [table.usuarioId, table.negocioId] })],
);
