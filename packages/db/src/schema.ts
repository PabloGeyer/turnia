import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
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
  // Fase 4: reservado a la espera de la seña; ocupa el horario hasta `vence_at`.
  "pendiente_sena",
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
    // Fase 4 (S6): minutos que un turno `pendiente_sena` conserva el horario antes de liberarse.
    senaPlazoPagoMinutos: integer("sena_plazo_pago_minutos").notNull().default(30),
    // Fase 5 (S8): info del negocio para el bot (`InfoNegocioConfig` de core). NULL = sin cargar (infoVacia).
    // La forma la valida el esquema de core en la app; la base solo exige un objeto acotado.
    info: jsonb("info"),
  },
  (table) => [
    check("config_turnos_anticipacion_min_check", sql`${table.anticipacionMinMinutos} >= 0`),
    check("config_turnos_anticipacion_max_check", sql`${table.anticipacionMaxDias} >= 0`),
    check("config_turnos_reembolso_check", sql`${table.senaReembolsableHastaHoras} >= 0`),
    check(
      "config_turnos_info_check",
      sql`${table.info} IS NULL OR (jsonb_typeof(${table.info}) = 'object' AND octet_length(${table.info}::text) <= 65536)`,
    ),
    check("config_turnos_sena_plazo_check", sql`${table.senaPlazoPagoMinutos} BETWEEN 5 AND 1440`),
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

// ---------------------------------------------------------------------------
// Fase 5: clientes del negocio, conversaciones de WhatsApp y mensajes. Ver
// drizzle/0014_clientes_conversaciones.sql para RLS, grants, triggers y funciones.
// El cliente se identifica por su número E.164 dentro de cada negocio; "borrar" anonimiza
// (telefono/nombre NULL + borrado_at) y conserva la fila para que turnos y pagos sigan consistentes.
// ---------------------------------------------------------------------------

export const cliente = pgTable(
  "cliente",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    // E.164 ("+5491155550000"); NULL solo cuando el cliente fue borrado.
    telefono: text("telefono"),
    nombre: text("nombre"),
    creadoAt: timestamp("creado_at", { withTimezone: true }).notNull().default(sql`now()`),
    ultimoContactoAt: timestamp("ultimo_contacto_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    // Borrado a pedido (Ley 25.326): telefono y nombre pasan a NULL, la fila queda.
    borradoAt: timestamp("borrado_at", { withTimezone: true }),
  },
  (table) => [
    // Target of the composite FKs (turno, conversacion) that pin rows to the same negocio.
    unique("cliente_id_negocio_unique").on(table.id, table.negocioId),
    // NULLs are distinct: any number of borrados coexist, and a borrado number can come back as a new cliente.
    unique("cliente_negocio_telefono_unique").on(table.negocioId, table.telefono),
    index("cliente_negocio_contacto_idx").on(table.negocioId, table.ultimoContactoAt),
    check(
      "cliente_telefono_check",
      sql`${table.telefono} IS NULL OR ${table.telefono} ~ '^[+][1-9][0-9]{7,14}$'`,
    ),
    check("cliente_nombre_check", sql`length(${table.nombre}) BETWEEN 1 AND 100`),
    check(
      "cliente_borrado_check",
      sql`(${table.borradoAt} IS NULL) = (${table.telefono} IS NOT NULL)
        AND (${table.borradoAt} IS NULL OR ${table.nombre} IS NULL)`,
    ),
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
    // Fase 4 (S6): solo mientras `estado = 'pendiente_sena'`; pasado este instante el turno se cancela solo.
    venceAt: timestamp("vence_at", { withTimezone: true }),
    // Fase 5: cliente del negocio (NULL en turnos anteriores o cargados a mano sin cliente). Inmutable.
    clienteId: uuid("cliente_id"),
    // Fase 6 (alertas): quién canceló (`cliente` | `negocio` | `reprogramacion`) y en qué estado estaba el turno (`reservado` |
    // `pendiente_sena`). NULL en turnos no cancelados, anteriores a la fase o vencidos sin pago. Lo escribe `cancelarTurno`/`reprogramarTurno`.
    canceladoPor: text("cancelado_por"),
    canceladoEstadoPrevio: text("cancelado_estado_previo"),
  },
  (table) => [
    check(
      "turno_cancelado_por_check",
      sql`(${table.canceladoPor} IS NULL) = (${table.canceladoEstadoPrevio} IS NULL)
        AND (${table.canceladoPor} IS NULL OR (${table.canceladoPor} IN ('cliente', 'negocio', 'reprogramacion')
          AND ${table.canceladoEstadoPrevio} IN ('reservado', 'pendiente_sena')))`,
    ),
    foreignKey({
      name: "turno_cliente_fk",
      columns: [table.clienteId, table.negocioId],
      foreignColumns: [cliente.id, cliente.negocioId],
    }),
    index("turno_cliente_idx").on(table.clienteId),
    // Target of the composite FK from `pago`.
    unique("turno_id_negocio_unique").on(table.id, table.negocioId),
    index("turno_pendiente_vence_idx")
      .on(table.venceAt)
      .where(sql`${table.estado} = 'pendiente_sena'`),
    check(
      "turno_vence_at_check",
      sql`(${table.estado} = 'pendiente_sena') = (${table.venceAt} IS NOT NULL)`,
    ),
    check(
      "turno_pendiente_sena_monto_check",
      sql`${table.estado} <> 'pendiente_sena' OR ${table.senaMonto} > 0`,
    ),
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
    // Fase 6: el autocompletado a las 48 h recorre los reservados por `fin`.
    index("turno_reservado_fin_idx").on(table.fin).where(sql`${table.estado} = 'reservado'`),
    index("turno_profesional_inicio_idx").on(table.profesionalId, table.inicio),
    check("turno_rango_check", sql`${table.fin} > ${table.inicio}`),
    check("turno_ocupado_check", sql`${table.ocupadoHasta} >= ${table.fin}`),
    check("turno_precio_check", sql`${table.precio} >= 0`),
    check("turno_sena_monto_check", sql`${table.senaMonto} >= 0`),
  ],
);

// ---------------------------------------------------------------------------
// Fase 4: pagos (Mercado Pago). Ver drizzle/0012_pagos.sql para RLS, grants,
// triggers y el rol `turnia_worker`. Los tokens se guardan SIEMPRE cifrados
// (AES-256-GCM, clave PAGOS_TOKENS_KEY): la base nunca ve el texto plano.
// ---------------------------------------------------------------------------

export const pagoEstadoEnum = pgEnum("pago_estado", [
  "pendiente",
  "aprobado",
  "rechazado",
  "reembolso_pendiente",
  "reembolsado",
  "reembolso_fallido",
]);

/** 1:1 con negocio. Solo los owners del negocio y el worker pueden leerla. */
export const mpCuenta = pgTable(
  "mp_cuenta",
  {
    negocioId: uuid("negocio_id")
      .primaryKey()
      .references(() => negocio.id, { onDelete: "cascade" }),
    mpUserId: text("mp_user_id").notNull(),
    // Texto cifrado opaco (nunca el token en claro).
    accessTokenCifrado: text("access_token_cifrado").notNull(),
    refreshTokenCifrado: text("refresh_token_cifrado").notNull(),
    expiraAt: timestamp("expira_at", { withTimezone: true }).notNull(),
    conectadoAt: timestamp("conectado_at", { withTimezone: true }).notNull().default(sql`now()`),
    scope: text("scope").notNull(),
  },
  (table) => [
    check(
      "mp_cuenta_tokens_check",
      sql`length(${table.accessTokenCifrado}) > 0 AND length(${table.refreshTokenCifrado}) > 0`,
    ),
  ],
);

export const pago = pgTable(
  "pago",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    turnoId: uuid("turno_id").notNull(),
    proveedor: text("proveedor").notNull().default("mercadopago"),
    preferenciaId: text("preferencia_id"),
    // URL de pago de Mercado Pago (https). La escribe SOLO el worker (único con acceso a los
    // tokens) una vez; `linkError` es un código corto cuando no se pudo crear (p. ej. mp_no_conectado).
    linkPago: text("link_pago"),
    linkError: text("link_error"),
    mpPaymentId: text("mp_payment_id"),
    // Pesos enteros: el snapshot de `turno.sena_monto`.
    monto: integer("monto").notNull(),
    estado: pagoEstadoEnum("estado").notNull().default("pendiente"),
    creadoAt: timestamp("creado_at", { withTimezone: true }).notNull().default(sql`now()`),
    actualizadoAt: timestamp("actualizado_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    aprobadoAt: timestamp("aprobado_at", { withTimezone: true }),
    // Por qué hay que devolver la plata: cancelado_cliente | cancelado_negocio | pago_tardio |
    // pago_duplicado (segundo pago del mismo turno) | monto_distinto (no coincide con la seña).
    reembolsoMotivo: text("reembolso_motivo"),
    reembolsoSolicitadoAt: timestamp("reembolso_solicitado_at", { withTimezone: true }),
    reembolsoId: text("reembolso_id"),
    reembolsadoAt: timestamp("reembolsado_at", { withTimezone: true }),
    // Intentos de reembolso ya resueltos (reembolsado o fallido); con 5 fallos ya no se reintenta solo.
    reembolsoIntentos: integer("reembolso_intentos").notNull().default(0),
    // Rechazos DEFINITIVOS de MP entre esos intentos: rotan la clave de idempotencia del reembolso
    // (un error transitorio reusa la clave; un rechazo, no). Siempre <= reembolso_intentos.
    reembolsoRechazos: integer("reembolso_rechazos").notNull().default(0),
    // Código corto y sanitizado (nunca texto del proveedor ni SQL).
    ultimoError: text("ultimo_error"),
  },
  (table) => [
    foreignKey({
      name: "pago_turno_fk",
      columns: [table.turnoId, table.negocioId],
      foreignColumns: [turno.id, turno.negocioId],
    }),
    // Un solo pago "vigente" por turno; los pagos extra (duplicados, monto distinto) nacen ya en
    // reembolso y no ocupan este lugar.
    uniqueIndex("pago_turno_vigente_unique")
      .on(table.turnoId)
      .where(sql`${table.estado} IN ('pendiente', 'aprobado')`),
    unique("pago_proveedor_payment_unique").on(table.proveedor, table.mpPaymentId),
    unique("pago_proveedor_preferencia_unique").on(table.proveedor, table.preferenciaId),
    index("pago_negocio_idx").on(table.negocioId),
    index("pago_reembolso_pendiente_idx")
      .on(table.reembolsoSolicitadoAt)
      .where(sql`${table.estado} = 'reembolso_pendiente'`),
    check("pago_proveedor_check", sql`${table.proveedor} = 'mercadopago'`),
    check("pago_monto_check", sql`${table.monto} > 0`),
    check(
      "pago_aprobado_check",
      sql`(${table.estado} IN ('aprobado', 'reembolso_pendiente', 'reembolsado', 'reembolso_fallido'))
        = (${table.mpPaymentId} IS NOT NULL AND ${table.aprobadoAt} IS NOT NULL)`,
    ),
    check(
      "pago_reembolso_check",
      sql`(${table.estado} IN ('reembolso_pendiente', 'reembolsado', 'reembolso_fallido'))
        = (${table.reembolsoMotivo} IS NOT NULL AND ${table.reembolsoSolicitadoAt} IS NOT NULL)
        AND (${table.reembolsoMotivo} IS NULL
          OR ${table.reembolsoMotivo} IN ('cancelado_cliente', 'cancelado_negocio', 'pago_tardio', 'pago_duplicado', 'monto_distinto'))
        AND (${table.estado} = 'reembolsado') = (${table.reembolsoId} IS NOT NULL AND ${table.reembolsadoAt} IS NOT NULL)`,
    ),
    check("pago_reembolso_intentos_check", sql`${table.reembolsoIntentos} >= 0`),
    check(
      "pago_reembolso_rechazos_check",
      sql`${table.reembolsoRechazos} >= 0 AND ${table.reembolsoRechazos} <= ${table.reembolsoIntentos}`,
    ),
    check("pago_ultimo_error_check", sql`length(${table.ultimoError}) <= 100`),
    check(
      "pago_link_check",
      sql`${table.linkPago} IS NULL OR (${table.linkPago} ~ '^https://[^/@[:space:]]+(/[^[:space:]]*)?$' AND length(${table.linkPago}) <= 2048)`,
    ),
    check(
      "pago_link_consistente_check",
      sql`${table.linkPago} IS NULL OR (${table.preferenciaId} IS NOT NULL AND ${table.linkError} IS NULL)`,
    ),
    check("pago_link_error_check", sql`length(${table.linkError}) <= 100`),
  ],
);

/**
 * Idempotencia de webhooks. Global (sin negocio) y sin acceso de `turnia_app`:
 * solo el rol `turnia_worker` la usa.
 */
export const webhookEvento = pgTable(
  "webhook_evento",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    proveedor: text("proveedor").notNull(),
    eventoId: text("evento_id").notNull(),
    recibidoAt: timestamp("recibido_at", { withTimezone: true }).notNull().default(sql`now()`),
    procesadoAt: timestamp("procesado_at", { withTimezone: true }),
    resultado: text("resultado"),
    // Para reprocesarlo sin que MP lo vuelva a mandar: ids que vinieron en la entrega (la fuente de
    // verdad sigue siendo la consulta del pago a MP).
    paymentId: text("payment_id"),
    mpUserId: text("mp_user_id"),
    // Reintentos agotados: NO es final (un cliente pudo pagar). Sigue fallido hasta que un job lo
    // procese bien (`procesado_at`); la reconciliación lo reintenta con backoff hasta 72 h y la
    // reentrega de MP lo reprocesa. `reproceso_*` llevan la cuenta y la próxima pasada.
    fallidoAt: timestamp("fallido_at", { withTimezone: true }),
    reprocesoIntentos: integer("reproceso_intentos").notNull().default(0),
    reprocesoProximoAt: timestamp("reproceso_proximo_at", { withTimezone: true }),
    abandonadoAt: timestamp("abandonado_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("webhook_evento_proveedor_evento_unique").on(table.proveedor, table.eventoId),
    index("webhook_evento_fallido_idx")
      .on(table.reprocesoProximoAt)
      .where(sql`${table.fallidoAt} IS NOT NULL AND ${table.procesadoAt} IS NULL`),
    check(
      "webhook_evento_payment_id_check",
      sql`${table.paymentId} IS NULL OR ${table.paymentId} ~ '^[A-Za-z0-9_-]{1,64}$'`,
    ),
    check(
      "webhook_evento_user_id_check",
      sql`${table.mpUserId} IS NULL OR ${table.mpUserId} ~ '^[0-9]{1,20}$'`,
    ),
    check(
      "webhook_evento_estado_check",
      sql`${table.procesadoAt} IS NULL OR ${table.fallidoAt} IS NULL`,
    ),
    check("webhook_evento_reproceso_check", sql`${table.reprocesoIntentos} >= 0`),
    check("webhook_evento_proveedor_check", sql`${table.proveedor} = 'mercadopago'`),
    check("webhook_evento_evento_id_check", sql`length(${table.eventoId}) BETWEEN 1 AND 128`),
    check("webhook_evento_resultado_check", sql`length(${table.resultado}) <= 100`),
  ],
);

export const conversacion = pgTable(
  "conversacion",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    clienteId: uuid("cliente_id").notNull(),
    // 'bot': contesta el bot. 'humano': el bot está pausado y contesta una persona desde el panel.
    estado: text("estado").notNull().default("bot"),
    derivadaAt: timestamp("derivada_at", { withTimezone: true }),
    // Código corto (a-z, 0-9, _), nunca texto del cliente.
    derivadaMotivo: text("derivada_motivo"),
    // Quien tomó la conversación (miembro del negocio). La FK a membresia (ON DELETE SET NULL) vive en la 0014.
    tomadaPor: uuid("tomada_por"),
    // Último mensaje ENTRANTE del cliente: abre la ventana de 24 h para texto libre.
    ultimoMensajeClienteAt: timestamp("ultimo_mensaje_cliente_at", { withTimezone: true }),
    creadoAt: timestamp("creado_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    unique("conversacion_id_negocio_unique").on(table.id, table.negocioId),
    unique("conversacion_negocio_cliente_unique").on(table.negocioId, table.clienteId),
    foreignKey({
      name: "conversacion_cliente_fk",
      columns: [table.clienteId, table.negocioId],
      foreignColumns: [cliente.id, cliente.negocioId],
    }).onDelete("cascade"),
    index("conversacion_negocio_estado_idx").on(table.negocioId, table.estado),
    check("conversacion_estado_check", sql`${table.estado} IN ('bot', 'humano')`),
    check(
      "conversacion_derivacion_check",
      sql`(${table.estado} = 'bot' AND ${table.derivadaAt} IS NULL AND ${table.derivadaMotivo} IS NULL AND ${table.tomadaPor} IS NULL)
        OR (${table.estado} = 'humano' AND ${table.derivadaAt} IS NOT NULL AND ${table.derivadaMotivo} IS NOT NULL)`,
    ),
    check("conversacion_motivo_check", sql`${table.derivadaMotivo} ~ '^[a-z0-9_]{1,100}$'`),
  ],
);

export const mensaje = pgTable(
  "mensaje",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    // Orden total dentro de la base (los instantes pueden empatar).
    orden: bigint("orden", { mode: "number" }).generatedAlwaysAsIdentity(),
    conversacionId: uuid("conversacion_id").notNull(),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    direccion: text("direccion").notNull(),
    autor: text("autor").notNull(),
    tipo: text("tipo").notNull(),
    // Texto (o transcripción del audio); NULL si todavía no hay o si se borró al cliente.
    contenido: text("contenido"),
    // Autor persona (miembro del negocio). La FK a membresia (ON DELETE SET NULL) vive en la 0014.
    usuarioId: uuid("usuario_id"),
    // Id de Meta (wamid.…): idempotencia de entrantes y de estados de envío. Único por negocio.
    waMessageId: text("wa_message_id"),
    // Solo salientes: pendiente | enviado | entregado | leido | fallido | cancelado.
    estadoEnvio: text("estado_envio"),
    creadoAt: timestamp("creado_at", { withTimezone: true }).notNull().default(sql`now()`),
    // Fase 5 · T5. Solo salientes del worker: clave de idempotencia del envío ("resp-<mensaje>", "link-<pago>"…).
    // Única por negocio: reintentar el mismo envío encuentra el mensaje ya guardado en vez de crear otro.
    claveEnvio: text("clave_envio"),
    // Fase 5 · T5. Solo entrantes: cuándo el bot terminó con el mensaje (respondió o lo descartó). NULL = pendiente.
    atendidoAt: timestamp("atendido_at", { withTimezone: true }),
  },
  (table) => [
    unique("mensaje_negocio_wa_message_unique").on(table.negocioId, table.waMessageId),
    unique("mensaje_negocio_clave_envio_unique").on(table.negocioId, table.claveEnvio),
    check(
      "mensaje_clave_envio_check",
      sql`${table.claveEnvio} IS NULL OR (length(${table.claveEnvio}) BETWEEN 1 AND 200 AND ${table.direccion} = 'saliente')`,
    ),
    check(
      "mensaje_atendido_check",
      sql`${table.atendidoAt} IS NULL OR ${table.direccion} = 'entrante'`,
    ),
    index("mensaje_entrante_pendiente_idx")
      .on(table.creadoAt)
      .where(sql`${table.direccion} = 'entrante' AND ${table.atendidoAt} IS NULL`),
    index("mensaje_saliente_pendiente_idx")
      .on(table.creadoAt)
      .where(sql`${table.direccion} = 'saliente' AND ${table.estadoEnvio} = 'pendiente'`),
    foreignKey({
      name: "mensaje_conversacion_fk",
      columns: [table.conversacionId, table.negocioId],
      foreignColumns: [conversacion.id, conversacion.negocioId],
    }).onDelete("cascade"),
    index("mensaje_conversacion_orden_idx").on(table.conversacionId, table.orden),
    check("mensaje_direccion_check", sql`${table.direccion} IN ('entrante', 'saliente')`),
    check("mensaje_autor_check", sql`${table.autor} IN ('cliente', 'bot', 'persona', 'sistema')`),
    check(
      "mensaje_tipo_check",
      sql`${table.tipo} IN ('texto', 'audio', 'imagen', 'otro', 'plantilla', 'link_sena')`,
    ),
    check(
      "mensaje_coherencia_check",
      sql`(${table.direccion} = 'entrante') = (${table.autor} = 'cliente')
        AND (${table.tipo} NOT IN ('audio', 'imagen', 'otro') OR ${table.direccion} = 'entrante')
        AND (${table.tipo} NOT IN ('plantilla', 'link_sena') OR ${table.direccion} = 'saliente')
        AND (${table.autor} = 'persona' OR ${table.usuarioId} IS NULL)`,
    ),
    check("mensaje_contenido_check", sql`length(${table.contenido}) BETWEEN 1 AND 4096`),
    check(
      "mensaje_wa_message_id_check",
      sql`length(${table.waMessageId}) BETWEEN 1 AND 256
        AND (${table.direccion} <> 'entrante' OR ${table.waMessageId} IS NOT NULL)`,
    ),
    check(
      "mensaje_estado_envio_check",
      sql`(${table.direccion} = 'entrante') = (${table.estadoEnvio} IS NULL)
        AND (${table.estadoEnvio} IS NULL OR ${table.estadoEnvio} IN ('pendiente', 'enviado', 'entregado', 'leido', 'fallido', 'cancelado'))`,
    ),
  ],
);

/** 1:1 con negocio. El token va cifrado (la base nunca lo ve en claro). Solo owners y el worker. */
export const waCuenta = pgTable(
  "wa_cuenta",
  {
    negocioId: uuid("negocio_id")
      .primaryKey()
      .references(() => negocio.id, { onDelete: "cascade" }),
    // Un número de WhatsApp pertenece a un solo negocio (único global).
    phoneNumberId: text("phone_number_id").notNull(),
    wabaId: text("waba_id").notNull(),
    // Número visible para el staff ("+54 9 11 …").
    displayPhone: text("display_phone").notNull(),
    // Texto cifrado opaco (nunca el token en claro).
    accessTokenCifrado: text("access_token_cifrado").notNull(),
    conectadoAt: timestamp("conectado_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    unique("wa_cuenta_phone_number_id_unique").on(table.phoneNumberId),
    check("wa_cuenta_phone_number_id_check", sql`${table.phoneNumberId} ~ '^[0-9]{1,32}$'`),
    check("wa_cuenta_waba_id_check", sql`${table.wabaId} ~ '^[0-9]{1,32}$'`),
    check("wa_cuenta_display_phone_check", sql`length(${table.displayPhone}) BETWEEN 1 AND 32`),
    check("wa_cuenta_token_check", sql`length(${table.accessTokenCifrado}) BETWEEN 1 AND 4096`),
  ],
);

// ---------------------------------------------------------------------------
// Fase 6: alertas por WhatsApp al celular del dueño, recordatorios y registro de lo enviado.
// Ver drizzle/0019_panel_alertas.sql para RLS, grants, triggers y funciones.
// ---------------------------------------------------------------------------

/**
 * 1:1 con negocio. Preferencias de alertas + celular del dueño (E.164) y su verificación. Solo owners
 * leen/escriben la tabla; el staff ve las preferencias por `alertas_preferencias()`. El código de verificación
 * (hash, vencimiento, intentos, pedido) lo escriben solo las funciones `alertas_pedir_verificacion` (owner: registra el pedido),
 * `alertas_generar_verificacion` (worker: guarda el hash del código que generó) y `alertas_confirmar_verificacion` (owner):
 * ningún rol tiene grant sobre esas columnas.
 */
export const alertasNegocio = pgTable(
  "alertas_negocio",
  {
    negocioId: uuid("negocio_id")
      .primaryKey()
      .references(() => negocio.id, { onDelete: "cascade" }),
    senaRecibida: boolean("sena_recibida").notNull().default(true),
    turnoCancelado: boolean("turno_cancelado").notNull().default(true),
    resumenDiario: boolean("resumen_diario").notNull().default(true),
    // Hora local del negocio (0-23).
    resumenDiarioHora: smallint("resumen_diario_hora").notNull().default(8),
    resumenSemanal: boolean("resumen_semanal").notNull().default(false),
    // 0 = domingo … 6 = sábado (como franja_horaria.dia_semana).
    resumenSemanalDia: smallint("resumen_semanal_dia").notNull().default(1),
    resumenSemanalHora: smallint("resumen_semanal_hora").notNull().default(9),
    algoAndaMal: boolean("algo_anda_mal").notNull().default(true),
    // Hora local a la que sale el recordatorio del día anterior (S8: 10:00 por defecto).
    recordatorioHora: smallint("recordatorio_hora").notNull().default(10),
    celularDueno: text("celular_dueno"),
    celularVerificadoAt: timestamp("celular_verificado_at", { withTimezone: true }),
    // HMAC-SHA256 hex del código de 6 dígitos (nunca el código).
    codigoHash: text("codigo_hash"),
    codigoExpiraAt: timestamp("codigo_expira_at", { withTimezone: true }),
    codigoIntentos: smallint("codigo_intentos").notNull().default(0),
    codigoPedidoAt: timestamp("codigo_pedido_at", { withTimezone: true }),
    // Pedido de verificación en curso (lo crea el owner; el worker genera el código para ESE pedido, una sola vez).
    codigoPedidoId: uuid("codigo_pedido_id"),
    // Tope diario de pedidos: ventana fija de 24 h desde el primer pedido, máximo 5 (cada pedido cuesta un mensaje).
    codigoPedidos: smallint("codigo_pedidos").notNull().default(0),
    codigoPedidosDesde: timestamp("codigo_pedidos_desde", { withTimezone: true }),
    actualizadoAt: timestamp("actualizado_at", { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    check("alertas_resumen_diario_hora_check", sql`${table.resumenDiarioHora} BETWEEN 0 AND 23`),
    check("alertas_resumen_semanal_dia_check", sql`${table.resumenSemanalDia} BETWEEN 0 AND 6`),
    check("alertas_resumen_semanal_hora_check", sql`${table.resumenSemanalHora} BETWEEN 0 AND 23`),
    check("alertas_recordatorio_hora_check", sql`${table.recordatorioHora} BETWEEN 0 AND 23`),
    check(
      "alertas_celular_check",
      sql`${table.celularDueno} IS NULL OR ${table.celularDueno} ~ '^[+][1-9][0-9]{7,14}$'`,
    ),
    check(
      "alertas_verificado_check",
      sql`${table.celularVerificadoAt} IS NULL OR ${table.celularDueno} IS NOT NULL`,
    ),
    check(
      "alertas_codigo_check",
      sql`(${table.codigoHash} IS NULL) = (${table.codigoExpiraAt} IS NULL)
        AND (${table.codigoHash} IS NULL OR ${table.codigoHash} ~ '^[0-9a-f]{64}$')
        AND ${table.codigoIntentos} BETWEEN 0 AND 5`,
    ),
    check("alertas_pedidos_check", sql`${table.codigoPedidos} BETWEEN 0 AND 5`),
  ],
);

export const NOTIFICACION_TIPOS = [
  "recordatorio",
  "sena_recibida",
  "turno_cancelado",
  "resumen_diario",
  "resumen_semanal",
  "algo_anda_mal",
  "verificacion",
] as const;

/** Idempotencia de alertas y recordatorios: una fila por (negocio, tipo, clave) = ya se mandó. Solo escribe el worker. */
export const notificacionEnviada = pgTable(
  "notificacion_enviada",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    tipo: text("tipo").notNull(),
    // Qué se avisó: id del turno, fecha local del resumen, id del pago, etc.
    clave: text("clave").notNull(),
    enviadoAt: timestamp("enviado_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    unique("notificacion_enviada_unique").on(table.negocioId, table.tipo, table.clave),
    check(
      "notificacion_enviada_tipo_check",
      sql`${table.tipo} IN ('recordatorio', 'sena_recibida', 'turno_cancelado', 'resumen_diario', 'resumen_semanal', 'algo_anda_mal', 'verificacion')`,
    ),
    check("notificacion_enviada_clave_check", sql`length(${table.clave}) BETWEEN 1 AND 200`),
    index("notificacion_enviada_enviado_idx").on(table.enviadoAt),
  ],
);

/** El cliente respondió "Confirmo" al recordatorio de ese turno. Una fila por turno; solo escribe el worker. */
export const confirmacionTurno = pgTable(
  "confirmacion_turno",
  {
    turnoId: uuid("turno_id").primaryKey(),
    negocioId: uuid("negocio_id")
      .notNull()
      .references(() => negocio.id, { onDelete: "cascade" }),
    confirmadoAt: timestamp("confirmado_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (table) => [
    foreignKey({
      name: "confirmacion_turno_turno_fk",
      columns: [table.turnoId, table.negocioId],
      foreignColumns: [turno.id, turno.negocioId],
    }).onDelete("cascade"),
  ],
);
