import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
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
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    unique("usuario_email_unique").on(table.email),
    check("usuario_email_lowercase", sql`${table.email} = lower(${table.email})`),
  ],
);

// Better Auth tables (session/account/verification), mapped to `usuario` for
// the user model. Ids stay uuid for consistency with the rest of the schema;
// `advanced.database.generateId: false` in the auth config lets Postgres
// generate them via the column default, same as every other table here.
export const session = pgTable(
  "session",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`now()`),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => usuario.id, { onDelete: "cascade" }),
  },
  (table) => [unique("session_token_unique").on(table.token)],
);

export const account = pgTable("account", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: uuid("user_id")
    .notNull()
    .references(() => usuario.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`now()`),
});

export const verification = pgTable("verification", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`),
});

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

// ---------------------------------------------------------------------------
// Fase 2: motor de turnos. Toda tabla cuelga de `negocio_id` con RLS (ver
// drizzle/0008_turnos_rls.sql). Los instantes son `timestamptz` (UTC), las
// franjas horarias son hora local del negocio (`config_turnos.zona_horaria`) y
// los montos son pesos enteros. Las exclusion constraints (doble reserva,
// franjas solapadas) y la FK profesional.usuario_id -> membresia no se pueden
// expresar en Drizzle: viven en drizzle/0007_turnos_constraints.sql.
// ---------------------------------------------------------------------------

export const senaTipoEnum = pgEnum("sena_tipo", ["ninguna", "fija", "porcentaje"]);
export const servicioSenaTipoEnum = pgEnum("servicio_sena_tipo", [
  "heredar",
  "ninguna",
  "fija",
  "porcentaje",
]);
export const turnoEstadoEnum = pgEnum("turno_estado", [
  "reservado",
  "cancelado",
  "completado",
  "ausente",
]);

export const configTurnos = pgTable(
  "config_turnos",
  {
    negocioId: uuid("negocio_id")
      .primaryKey()
      .references(() => negocio.id, { onDelete: "cascade" }),
    zonaHoraria: text("zona_horaria").notNull().default("America/Argentina/Buenos_Aires"),
    anticipacionMinMinutos: integer("anticipacion_min_minutos").notNull().default(60),
    anticipacionMaxDias: integer("anticipacion_max_dias").notNull().default(30),
    atiendeFeriados: boolean("atiende_feriados").notNull().default(false),
    senaTipo: senaTipoEnum("sena_tipo").notNull().default("ninguna"),
    senaValor: integer("sena_valor"),
    senaReembolsableHastaHoras: integer("sena_reembolsable_hasta_horas").notNull().default(24),
  },
  (table) => [
    check("config_turnos_anticipacion_min_check", sql`${table.anticipacionMinMinutos} >= 0`),
    check("config_turnos_anticipacion_max_check", sql`${table.anticipacionMaxDias} >= 0`),
    check("config_turnos_reembolso_check", sql`${table.senaReembolsableHastaHoras} >= 0`),
    check(
      "config_turnos_sena_check",
      sql`(${table.senaTipo} = 'ninguna' AND ${table.senaValor} IS NULL)
        OR (${table.senaTipo} = 'fija' AND coalesce(${table.senaValor}, 0) > 0)
        OR (${table.senaTipo} = 'porcentaje' AND coalesce(${table.senaValor}, 0) BETWEEN 1 AND 100)`,
    ),
  ],
);

export const servicio = pgTable(
  "servicio",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    // Stable identity inside the negocio (used by the config assistant, Fase 3). New rows
    // that do not choose one get a random slug-shaped value; 0011 backfilled existing rows.
    clave: text("clave").notNull().default(sql`replace(gen_random_uuid()::text, '-', '')`),
    nombre: text("nombre").notNull(),
    duracionMin: integer("duracion_min").notNull(),
    precio: integer("precio").notNull(),
    margenMin: integer("margen_min").notNull().default(0),
    senaTipo: servicioSenaTipoEnum("sena_tipo").notNull().default("heredar"),
    senaValor: integer("sena_valor"),
    activo: boolean("activo").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    // Target of the composite FKs that pin referencing rows to the same negocio.
    unique("servicio_id_negocio_unique").on(table.id, table.negocioId),
    unique("servicio_negocio_clave_unique").on(table.negocioId, table.clave),
    check("servicio_clave_check", sql`${table.clave} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
    index("servicio_negocio_idx").on(table.negocioId),
    check(
      "servicio_duracion_check",
      sql`${table.duracionMin} > 0 AND ${table.duracionMin} % 5 = 0`,
    ),
    check("servicio_precio_check", sql`${table.precio} >= 0`),
    check("servicio_margen_check", sql`${table.margenMin} >= 0`),
    check(
      "servicio_sena_check",
      sql`(${table.senaTipo} IN ('heredar', 'ninguna') AND ${table.senaValor} IS NULL)
        OR (${table.senaTipo} = 'fija' AND coalesce(${table.senaValor}, 0) > 0)
        OR (${table.senaTipo} = 'porcentaje' AND coalesce(${table.senaValor}, 0) BETWEEN 1 AND 100)`,
    ),
  ],
);

export const profesional = pgTable(
  "profesional",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    clave: text("clave").notNull().default(sql`replace(gen_random_uuid()::text, '-', '')`),
    nombre: text("nombre").notNull(),
    // Future staff login. Must be a member of the same negocio (composite FK to
    // membresia in 0007_turnos_constraints.sql, ON DELETE SET NULL (usuario_id)).
    usuarioId: uuid("usuario_id"),
    activo: boolean("activo").notNull().default(true),
    // Recurring weekly days off, 0 = domingo … 6 = sábado.
    diasFranco: smallint("dias_franco").array().notNull().default(sql`'{}'::smallint[]`),
    // true = own franjas (possibly none) replace the negocio's; false = follow the negocio (S5).
    horariosPropios: boolean("horarios_propios").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    unique("profesional_id_negocio_unique").on(table.id, table.negocioId),
    unique("profesional_negocio_clave_unique").on(table.negocioId, table.clave),
    check("profesional_clave_check", sql`${table.clave} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
    check(
      "profesional_dias_franco_check",
      sql`${table.diasFranco} <@ ARRAY[0, 1, 2, 3, 4, 5, 6]::smallint[]`,
    ),
    index("profesional_negocio_idx").on(table.negocioId),
  ],
);

export const profesionalServicio = pgTable(
  "profesional_servicio",
  {
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    profesionalId: uuid("profesional_id").notNull(),
    servicioId: uuid("servicio_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.profesionalId, table.servicioId] }),
    foreignKey({
      name: "profesional_servicio_profesional_fk",
      columns: [table.profesionalId, table.negocioId],
      foreignColumns: [profesional.id, profesional.negocioId],
    }).onDelete("cascade"),
    foreignKey({
      name: "profesional_servicio_servicio_fk",
      columns: [table.servicioId, table.negocioId],
      foreignColumns: [servicio.id, servicio.negocioId],
    }).onDelete("cascade"),
    index("profesional_servicio_servicio_idx").on(table.servicioId),
  ],
);

export const franjaHoraria = pgTable(
  "franja_horaria",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    // null = horario del negocio (S5).
    profesionalId: uuid("profesional_id"),
    // 0 = domingo … 6 = sábado.
    diaSemana: smallint("dia_semana").notNull(),
    desde: time("desde").notNull(),
    hasta: time("hasta").notNull(),
  },
  (table) => [
    foreignKey({
      name: "franja_horaria_profesional_fk",
      columns: [table.profesionalId, table.negocioId],
      foreignColumns: [profesional.id, profesional.negocioId],
    }).onDelete("cascade"),
    index("franja_horaria_negocio_idx").on(table.negocioId),
    check("franja_horaria_dia_check", sql`${table.diaSemana} BETWEEN 0 AND 6`),
    check("franja_horaria_rango_check", sql`${table.desde} < ${table.hasta}`),
  ],
);

export const bloqueo = pgTable(
  "bloqueo",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    // null = bloqueo de todo el negocio.
    profesionalId: uuid("profesional_id"),
    inicio: timestamp("inicio", { withTimezone: true }).notNull(),
    fin: timestamp("fin", { withTimezone: true }).notNull(),
    motivo: text("motivo"),
  },
  (table) => [
    foreignKey({
      name: "bloqueo_profesional_fk",
      columns: [table.profesionalId, table.negocioId],
      foreignColumns: [profesional.id, profesional.negocioId],
    }).onDelete("cascade"),
    index("bloqueo_negocio_inicio_idx").on(table.negocioId, table.inicio),
    check("bloqueo_rango_check", sql`${table.fin} > ${table.inicio}`),
  ],
);

// Global table (no negocio_id): national holidays, loaded by migrations/seed.
export const feriado = pgTable(
  "feriado",
  {
    fecha: date("fecha").primaryKey(),
    nombre: text("nombre").notNull(),
    tipo: text("tipo").notNull().default("nacional"),
  },
  (table) => [
    check("feriado_tipo_check", sql`${table.tipo} IN ('nacional', 'puente', 'no_laborable')`),
  ],
);

export const turno = pgTable(
  "turno",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    profesionalId: uuid("profesional_id").notNull(),
    servicioId: uuid("servicio_id").notNull(),
    clienteNombre: text("cliente_nombre").notNull(),
    clienteTelefono: text("cliente_telefono").notNull(),
    inicio: timestamp("inicio", { withTimezone: true }).notNull(),
    // Visible end (inicio + duración).
    fin: timestamp("fin", { withTimezone: true }).notNull(),
    // fin + margen del servicio: lo que realmente ocupa la agenda (S11).
    ocupadoHasta: timestamp("ocupado_hasta", { withTimezone: true }).notNull(),
    estado: turnoEstadoEnum("estado").notNull().default("reservado"),
    // Snapshots al reservar: cambiar el servicio después no altera turnos existentes.
    precio: integer("precio").notNull(),
    senaMonto: integer("sena_monto").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
    canceladoAt: timestamp("cancelado_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "turno_profesional_fk",
      columns: [table.profesionalId, table.negocioId],
      foreignColumns: [profesional.id, profesional.negocioId],
    }),
    foreignKey({
      name: "turno_servicio_fk",
      columns: [table.servicioId, table.negocioId],
      foreignColumns: [servicio.id, servicio.negocioId],
    }),
    index("turno_negocio_inicio_idx").on(table.negocioId, table.inicio),
    index("turno_profesional_inicio_idx").on(table.profesionalId, table.inicio),
    check("turno_rango_check", sql`${table.fin} > ${table.inicio}`),
    check("turno_ocupado_check", sql`${table.ocupadoHasta} >= ${table.fin}`),
    check("turno_precio_check", sql`${table.precio} >= 0`),
    check("turno_sena_monto_check", sql`${table.senaMonto} >= 0`),
  ],
);
