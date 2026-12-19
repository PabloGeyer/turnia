CREATE TYPE "public"."sena_tipo" AS ENUM('ninguna', 'fija', 'porcentaje');--> statement-breakpoint
CREATE TYPE "public"."servicio_sena_tipo" AS ENUM('heredar', 'ninguna', 'fija', 'porcentaje');--> statement-breakpoint
CREATE TYPE "public"."turno_estado" AS ENUM('reservado', 'cancelado', 'completado', 'ausente');--> statement-breakpoint
CREATE TABLE "bloqueo" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"profesional_id" uuid,
	"inicio" timestamp with time zone NOT NULL,
	"fin" timestamp with time zone NOT NULL,
	"motivo" text,
	CONSTRAINT "bloqueo_rango_check" CHECK ("bloqueo"."fin" > "bloqueo"."inicio")
);
--> statement-breakpoint
CREATE TABLE "config_turnos" (
	"negocio_id" uuid PRIMARY KEY NOT NULL,
	"zona_horaria" text DEFAULT 'America/Argentina/Buenos_Aires' NOT NULL,
	"anticipacion_min_minutos" integer DEFAULT 60 NOT NULL,
	"anticipacion_max_dias" integer DEFAULT 30 NOT NULL,
	"atiende_feriados" boolean DEFAULT false NOT NULL,
	"sena_tipo" "sena_tipo" DEFAULT 'ninguna' NOT NULL,
	"sena_valor" integer,
	"sena_reembolsable_hasta_horas" integer DEFAULT 24 NOT NULL,
	CONSTRAINT "config_turnos_anticipacion_min_check" CHECK ("config_turnos"."anticipacion_min_minutos" >= 0),
	CONSTRAINT "config_turnos_anticipacion_max_check" CHECK ("config_turnos"."anticipacion_max_dias" >= 0),
	CONSTRAINT "config_turnos_reembolso_check" CHECK ("config_turnos"."sena_reembolsable_hasta_horas" >= 0),
	CONSTRAINT "config_turnos_sena_check" CHECK (("config_turnos"."sena_tipo" = 'ninguna' AND "config_turnos"."sena_valor" IS NULL)
        OR ("config_turnos"."sena_tipo" = 'fija' AND coalesce("config_turnos"."sena_valor", 0) > 0)
        OR ("config_turnos"."sena_tipo" = 'porcentaje' AND coalesce("config_turnos"."sena_valor", 0) BETWEEN 1 AND 100))
);
--> statement-breakpoint
CREATE TABLE "feriado" (
	"fecha" date PRIMARY KEY NOT NULL,
	"nombre" text NOT NULL,
	"tipo" text DEFAULT 'nacional' NOT NULL,
	CONSTRAINT "feriado_tipo_check" CHECK ("feriado"."tipo" IN ('nacional', 'puente', 'no_laborable'))
);
--> statement-breakpoint
CREATE TABLE "franja_horaria" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"profesional_id" uuid,
	"dia_semana" smallint NOT NULL,
	"desde" time NOT NULL,
	"hasta" time NOT NULL,
	CONSTRAINT "franja_horaria_dia_check" CHECK ("franja_horaria"."dia_semana" BETWEEN 0 AND 6),
	CONSTRAINT "franja_horaria_rango_check" CHECK ("franja_horaria"."desde" < "franja_horaria"."hasta")
);
--> statement-breakpoint
CREATE TABLE "profesional" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"nombre" text NOT NULL,
	"usuario_id" uuid,
	"activo" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profesional_id_negocio_unique" UNIQUE("id","negocio_id")
);
--> statement-breakpoint
CREATE TABLE "profesional_servicio" (
	"negocio_id" uuid NOT NULL,
	"profesional_id" uuid NOT NULL,
	"servicio_id" uuid NOT NULL,
	CONSTRAINT "profesional_servicio_profesional_id_servicio_id_pk" PRIMARY KEY("profesional_id","servicio_id")
);
--> statement-breakpoint
CREATE TABLE "servicio" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"nombre" text NOT NULL,
	"duracion_min" integer NOT NULL,
	"precio" integer NOT NULL,
	"margen_min" integer DEFAULT 0 NOT NULL,
	"sena_tipo" "servicio_sena_tipo" DEFAULT 'heredar' NOT NULL,
	"sena_valor" integer,
	"activo" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "servicio_id_negocio_unique" UNIQUE("id","negocio_id"),
	CONSTRAINT "servicio_duracion_check" CHECK ("servicio"."duracion_min" > 0 AND "servicio"."duracion_min" % 5 = 0),
	CONSTRAINT "servicio_precio_check" CHECK ("servicio"."precio" >= 0),
	CONSTRAINT "servicio_margen_check" CHECK ("servicio"."margen_min" >= 0),
	CONSTRAINT "servicio_sena_check" CHECK (("servicio"."sena_tipo" IN ('heredar', 'ninguna') AND "servicio"."sena_valor" IS NULL)
        OR ("servicio"."sena_tipo" = 'fija' AND coalesce("servicio"."sena_valor", 0) > 0)
        OR ("servicio"."sena_tipo" = 'porcentaje' AND coalesce("servicio"."sena_valor", 0) BETWEEN 1 AND 100))
);
--> statement-breakpoint
CREATE TABLE "turno" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"profesional_id" uuid NOT NULL,
	"servicio_id" uuid NOT NULL,
	"cliente_nombre" text NOT NULL,
	"cliente_telefono" text NOT NULL,
	"inicio" timestamp with time zone NOT NULL,
	"fin" timestamp with time zone NOT NULL,
	"ocupado_hasta" timestamp with time zone NOT NULL,
	"estado" "turno_estado" DEFAULT 'reservado' NOT NULL,
	"precio" integer NOT NULL,
	"sena_monto" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelado_at" timestamp with time zone,
	CONSTRAINT "turno_rango_check" CHECK ("turno"."fin" > "turno"."inicio"),
	CONSTRAINT "turno_ocupado_check" CHECK ("turno"."ocupado_hasta" >= "turno"."fin"),
	CONSTRAINT "turno_precio_check" CHECK ("turno"."precio" >= 0),
	CONSTRAINT "turno_sena_monto_check" CHECK ("turno"."sena_monto" >= 0)
);
--> statement-breakpoint
ALTER TABLE "bloqueo" ADD CONSTRAINT "bloqueo_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bloqueo" ADD CONSTRAINT "bloqueo_profesional_fk" FOREIGN KEY ("profesional_id","negocio_id") REFERENCES "public"."profesional"("id","negocio_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_turnos" ADD CONSTRAINT "config_turnos_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "franja_horaria" ADD CONSTRAINT "franja_horaria_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "franja_horaria" ADD CONSTRAINT "franja_horaria_profesional_fk" FOREIGN KEY ("profesional_id","negocio_id") REFERENCES "public"."profesional"("id","negocio_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profesional" ADD CONSTRAINT "profesional_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profesional_servicio" ADD CONSTRAINT "profesional_servicio_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profesional_servicio" ADD CONSTRAINT "profesional_servicio_profesional_fk" FOREIGN KEY ("profesional_id","negocio_id") REFERENCES "public"."profesional"("id","negocio_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profesional_servicio" ADD CONSTRAINT "profesional_servicio_servicio_fk" FOREIGN KEY ("servicio_id","negocio_id") REFERENCES "public"."servicio"("id","negocio_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "servicio" ADD CONSTRAINT "servicio_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turno" ADD CONSTRAINT "turno_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turno" ADD CONSTRAINT "turno_profesional_fk" FOREIGN KEY ("profesional_id","negocio_id") REFERENCES "public"."profesional"("id","negocio_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turno" ADD CONSTRAINT "turno_servicio_fk" FOREIGN KEY ("servicio_id","negocio_id") REFERENCES "public"."servicio"("id","negocio_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bloqueo_negocio_inicio_idx" ON "bloqueo" USING btree ("negocio_id","inicio");--> statement-breakpoint
CREATE INDEX "franja_horaria_negocio_idx" ON "franja_horaria" USING btree ("negocio_id");--> statement-breakpoint
CREATE INDEX "profesional_negocio_idx" ON "profesional" USING btree ("negocio_id");--> statement-breakpoint
CREATE INDEX "profesional_servicio_servicio_idx" ON "profesional_servicio" USING btree ("servicio_id");--> statement-breakpoint
CREATE INDEX "servicio_negocio_idx" ON "servicio" USING btree ("negocio_id");--> statement-breakpoint
CREATE INDEX "turno_negocio_inicio_idx" ON "turno" USING btree ("negocio_id","inicio");--> statement-breakpoint
CREATE INDEX "turno_profesional_inicio_idx" ON "turno" USING btree ("profesional_id","inicio");