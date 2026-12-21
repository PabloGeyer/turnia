-- Fase 4 (T2): pagos con Mercado Pago. Generada con drizzle-kit + SQL a mano.
--
-- turno_estado gana 'pendiente_sena'. NO se usa `ALTER TYPE ... ADD VALUE`: el
-- migrador de Drizzle corre todas las migraciones pendientes en UNA transaccion
-- y Postgres no deja usar un valor de enum agregado en la misma transaccion
-- (55P04) salvo que el tipo tambien se haya creado en ella; la exclusion
-- constraint de mas abajo lo necesita. Se recrea el tipo (rename + create +
-- ALTER COLUMN ... TYPE), que funciona tanto sobre una base nueva como sobre una
-- que ya estaba en 0011.

-- La constraint depende de turno.estado: se suelta y se recrea al final con
-- 'pendiente_sena' ocupando el horario.
ALTER TABLE "turno" DROP CONSTRAINT "turno_sin_doble_reserva";--> statement-breakpoint
ALTER TABLE "turno" ALTER COLUMN "estado" DROP DEFAULT;--> statement-breakpoint
ALTER TYPE "public"."turno_estado" RENAME TO "turno_estado_old";--> statement-breakpoint
CREATE TYPE "public"."turno_estado" AS ENUM('pendiente_sena', 'reservado', 'cancelado', 'completado', 'ausente');--> statement-breakpoint
ALTER TABLE "turno" ALTER COLUMN "estado" TYPE "public"."turno_estado" USING "estado"::text::"public"."turno_estado";--> statement-breakpoint
ALTER TABLE "turno" ALTER COLUMN "estado" SET DEFAULT 'reservado';--> statement-breakpoint
DROP TYPE "public"."turno_estado_old";--> statement-breakpoint
CREATE TYPE "public"."pago_estado" AS ENUM('pendiente', 'aprobado', 'rechazado', 'reembolso_pendiente', 'reembolsado', 'reembolso_fallido');--> statement-breakpoint
CREATE TABLE "mp_cuenta" (
	"negocio_id" uuid PRIMARY KEY NOT NULL,
	"mp_user_id" text NOT NULL,
	"access_token_cifrado" text NOT NULL,
	"refresh_token_cifrado" text NOT NULL,
	"expira_at" timestamp with time zone NOT NULL,
	"conectado_at" timestamp with time zone DEFAULT now() NOT NULL,
	"scope" text NOT NULL,
	CONSTRAINT "mp_cuenta_tokens_check" CHECK (length("mp_cuenta"."access_token_cifrado") > 0 AND length("mp_cuenta"."refresh_token_cifrado") > 0)
);
--> statement-breakpoint
CREATE TABLE "pago" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"turno_id" uuid NOT NULL,
	"proveedor" text DEFAULT 'mercadopago' NOT NULL,
	"preferencia_id" text,
	"link_pago" text,
	"link_error" text,
	"mp_payment_id" text,
	"monto" integer NOT NULL,
	"estado" "pago_estado" DEFAULT 'pendiente' NOT NULL,
	"creado_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actualizado_at" timestamp with time zone DEFAULT now() NOT NULL,
	"aprobado_at" timestamp with time zone,
	"reembolso_motivo" text,
	"reembolso_solicitado_at" timestamp with time zone,
	"reembolso_id" text,
	"reembolsado_at" timestamp with time zone,
	"reembolso_intentos" integer DEFAULT 0 NOT NULL,
	"reembolso_rechazos" integer DEFAULT 0 NOT NULL,
	"ultimo_error" text,
	CONSTRAINT "pago_proveedor_payment_unique" UNIQUE("proveedor","mp_payment_id"),
	CONSTRAINT "pago_proveedor_preferencia_unique" UNIQUE("proveedor","preferencia_id"),
	CONSTRAINT "pago_proveedor_check" CHECK ("pago"."proveedor" = 'mercadopago'),
	CONSTRAINT "pago_monto_check" CHECK ("pago"."monto" > 0),
	CONSTRAINT "pago_aprobado_check" CHECK (("pago"."estado" IN ('aprobado', 'reembolso_pendiente', 'reembolsado', 'reembolso_fallido'))
        = ("pago"."mp_payment_id" IS NOT NULL AND "pago"."aprobado_at" IS NOT NULL)),
	CONSTRAINT "pago_reembolso_check" CHECK (("pago"."estado" IN ('reembolso_pendiente', 'reembolsado', 'reembolso_fallido'))
        = ("pago"."reembolso_motivo" IS NOT NULL AND "pago"."reembolso_solicitado_at" IS NOT NULL)
        AND ("pago"."reembolso_motivo" IS NULL
          OR "pago"."reembolso_motivo" IN ('cancelado_cliente', 'cancelado_negocio', 'pago_tardio', 'pago_duplicado', 'monto_distinto'))
        AND ("pago"."estado" = 'reembolsado') = ("pago"."reembolso_id" IS NOT NULL AND "pago"."reembolsado_at" IS NOT NULL)),
	CONSTRAINT "pago_reembolso_intentos_check" CHECK ("pago"."reembolso_intentos" >= 0),
	CONSTRAINT "pago_reembolso_rechazos_check" CHECK ("pago"."reembolso_rechazos" >= 0 AND "pago"."reembolso_rechazos" <= "pago"."reembolso_intentos"),
	CONSTRAINT "pago_ultimo_error_check" CHECK (length("pago"."ultimo_error") <= 100),
	CONSTRAINT "pago_link_check" CHECK ("pago"."link_pago" IS NULL OR ("pago"."link_pago" ~ '^https://[^/@[:space:]]+(/[^[:space:]]*)?$' AND length("pago"."link_pago") <= 2048)),
	CONSTRAINT "pago_link_consistente_check" CHECK ("pago"."link_pago" IS NULL OR ("pago"."preferencia_id" IS NOT NULL AND "pago"."link_error" IS NULL)),
	CONSTRAINT "pago_link_error_check" CHECK (length("pago"."link_error") <= 100)
);
--> statement-breakpoint
CREATE TABLE "webhook_evento" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"proveedor" text NOT NULL,
	"evento_id" text NOT NULL,
	"recibido_at" timestamp with time zone DEFAULT now() NOT NULL,
	"procesado_at" timestamp with time zone,
	"resultado" text,
	"payment_id" text,
	"mp_user_id" text,
	"fallido_at" timestamp with time zone,
	"reproceso_intentos" integer DEFAULT 0 NOT NULL,
	"reproceso_proximo_at" timestamp with time zone,
	"abandonado_at" timestamp with time zone,
	CONSTRAINT "webhook_evento_proveedor_check" CHECK ("webhook_evento"."proveedor" = 'mercadopago'),
	CONSTRAINT "webhook_evento_evento_id_check" CHECK (length("webhook_evento"."evento_id") BETWEEN 1 AND 128),
	CONSTRAINT "webhook_evento_resultado_check" CHECK (length("webhook_evento"."resultado") <= 100),
	CONSTRAINT "webhook_evento_payment_id_check" CHECK ("webhook_evento"."payment_id" IS NULL OR "webhook_evento"."payment_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "webhook_evento_user_id_check" CHECK ("webhook_evento"."mp_user_id" IS NULL OR "webhook_evento"."mp_user_id" ~ '^[0-9]{1,20}$'),
	CONSTRAINT "webhook_evento_estado_check" CHECK ("webhook_evento"."procesado_at" IS NULL OR "webhook_evento"."fallido_at" IS NULL),
	CONSTRAINT "webhook_evento_reproceso_check" CHECK ("webhook_evento"."reproceso_intentos" >= 0)
);
--> statement-breakpoint
ALTER TABLE "config_turnos" ADD COLUMN "sena_plazo_pago_minutos" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "turno" ADD COLUMN "vence_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "turno" ADD CONSTRAINT "turno_id_negocio_unique" UNIQUE("id","negocio_id");--> statement-breakpoint
ALTER TABLE "mp_cuenta" ADD CONSTRAINT "mp_cuenta_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pago" ADD CONSTRAINT "pago_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pago" ADD CONSTRAINT "pago_turno_fk" FOREIGN KEY ("turno_id","negocio_id") REFERENCES "public"."turno"("id","negocio_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pago_negocio_idx" ON "pago" USING btree ("negocio_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pago_turno_vigente_unique" ON "pago" USING btree ("turno_id") WHERE "pago"."estado" IN ('pendiente', 'aprobado');--> statement-breakpoint
CREATE INDEX "pago_reembolso_pendiente_idx" ON "pago" USING btree ("reembolso_solicitado_at") WHERE "pago"."estado" = 'reembolso_pendiente';--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_evento_proveedor_evento_unique" ON "webhook_evento" USING btree ("proveedor","evento_id");--> statement-breakpoint
CREATE INDEX "webhook_evento_fallido_idx" ON "webhook_evento" USING btree ("reproceso_proximo_at") WHERE "webhook_evento"."fallido_at" IS NOT NULL AND "webhook_evento"."procesado_at" IS NULL;--> statement-breakpoint
CREATE INDEX "turno_pendiente_vence_idx" ON "turno" USING btree ("vence_at") WHERE "turno"."estado" = 'pendiente_sena';--> statement-breakpoint
ALTER TABLE "config_turnos" ADD CONSTRAINT "config_turnos_sena_plazo_check" CHECK ("config_turnos"."sena_plazo_pago_minutos" BETWEEN 5 AND 1440);--> statement-breakpoint
ALTER TABLE "turno" ADD CONSTRAINT "turno_vence_at_check" CHECK (("turno"."estado" = 'pendiente_sena') = ("turno"."vence_at" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "turno" ADD CONSTRAINT "turno_pendiente_sena_monto_check" CHECK ("turno"."estado" <> 'pendiente_sena' OR "turno"."sena_monto" > 0);
--> statement-breakpoint

-- S6: un turno pendiente de seña OCUPA el horario hasta que vence o se confirma.
ALTER TABLE turno
  ADD CONSTRAINT turno_sin_doble_reserva
  EXCLUDE USING gist (
    profesional_id WITH =,
    tstzrange(inicio, ocupado_hasta, '[)') WITH &&
  )
  WHERE (estado IN ('pendiente_sena', 'reservado', 'completado', 'ausente'));
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Rol del worker (webhooks de Mercado Pago, vencimientos, reembolsos). Mismo
-- modelo que turnia_auth (0004): NOLOGIN, sin BYPASSRLS; el rol de login real se
-- crea fuera de las migraciones y se le hace GRANT turnia_worker. Trabaja sin
-- tenant (un webhook o el vencimiento cruzan negocios), asi que sus politicas
-- son TO turnia_worker USING (true) pero los GRANTs lo limitan a lo minimo:
-- columnas puntuales de turno/pago/mp_cuenta y webhook_evento. turnia_app no
-- tiene NINGUN acceso a webhook_evento.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'turnia_worker') THEN
    CREATE ROLE turnia_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO turnia_worker;
--> statement-breakpoint
-- Las politicas PUBLIC de turno (0008) evaluan estas funciones tambien para el
-- worker (sin contexto devuelven false/null): sin EXECUTE fallarian con 42501.
GRANT EXECUTE ON FUNCTION app_setting_uuid(text), es_miembro(uuid), es_owner(uuid) TO turnia_worker;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- turno: maquina de estados con pendiente_sena. Misma funcion que 0010
-- (SECURITY INVOKER, tablas calificadas con public., search_path fijado con
-- pg_temp al final); cambios marcados con "Fase 4".
--   pendiente_sena -> reservado   solo con un pago 'aprobado' del turno (el
--                                 vencimiento se evalua en la app con `ahora`)
--   pendiente_sena -> cancelado   con cancelado_at
--   pendiente_sena -> otro        rechazado (turno_estado_transicion)
--   vence_at                      solo cambia al salir de pendiente_sena (la
--                                 CHECK turno_vence_at_check lo deja NULL)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION turno_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  s public.servicio%ROWTYPE;
  p_activo boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.negocio_id IS DISTINCT FROM OLD.negocio_id
       OR NEW.profesional_id IS DISTINCT FROM OLD.profesional_id
       OR NEW.servicio_id IS DISTINCT FROM OLD.servicio_id
       OR NEW.cliente_nombre IS DISTINCT FROM OLD.cliente_nombre
       OR NEW.cliente_telefono IS DISTINCT FROM OLD.cliente_telefono
       OR NEW.inicio IS DISTINCT FROM OLD.inicio
       OR NEW.fin IS DISTINCT FROM OLD.fin
       OR NEW.ocupado_hasta IS DISTINCT FROM OLD.ocupado_hasta
       OR NEW.precio IS DISTINCT FROM OLD.precio
       OR NEW.sena_monto IS DISTINCT FROM OLD.sena_monto
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       -- Fase 4: el plazo no se extiende; solo se limpia al salir de pendiente_sena.
       OR (NEW.vence_at IS DISTINCT FROM OLD.vence_at
           AND NOT (OLD.estado = 'pendiente_sena' AND NEW.estado <> 'pendiente_sena')) THEN
      RAISE EXCEPTION 'turno %: only estado and cancelado_at can change', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_inmutable';
    END IF;
    -- State machine: reservado -> cancelado | completado | ausente;
    -- pendiente_sena -> reservado (pago aprobado) | cancelado. The rest are
    -- final. cancelado_at is set exactly when (and only when) cancelling.
    IF NEW.estado IS DISTINCT FROM OLD.estado THEN
      IF OLD.estado = 'pendiente_sena' THEN
        IF NEW.estado NOT IN ('reservado', 'cancelado') THEN
          RAISE EXCEPTION 'turno %: pendiente_sena only goes to reservado or cancelado', OLD.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
        END IF;
        IF NEW.estado = 'reservado' AND NOT EXISTS (
          SELECT 1 FROM public.pago
          WHERE turno_id = OLD.id AND negocio_id = OLD.negocio_id AND estado = 'aprobado'
        ) THEN
          RAISE EXCEPTION 'turno %: reservado from pendiente_sena requires an approved pago', OLD.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
        END IF;
      ELSIF OLD.estado <> 'reservado' THEN
        RAISE EXCEPTION 'turno %: % is final', OLD.id, OLD.estado
          USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
      ELSIF NEW.estado = 'pendiente_sena' THEN
        RAISE EXCEPTION 'turno %: reservado cannot go back to pendiente_sena', OLD.id
          USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
      END IF;
    ELSIF NEW.cancelado_at IS DISTINCT FROM OLD.cancelado_at THEN
      RAISE EXCEPTION 'turno %: cancelado_at changes only when cancelling', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
    END IF;
    IF (NEW.estado = 'cancelado') <> (NEW.cancelado_at IS NOT NULL) THEN
      RAISE EXCEPTION 'turno %: cancelado_at must be set exactly when estado is cancelado', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
    END IF;
    RETURN NEW;
  END IF;

  SELECT * INTO s FROM public.servicio
    WHERE id = NEW.servicio_id AND negocio_id = NEW.negocio_id;
  IF NOT FOUND OR NOT s.activo THEN
    RAISE EXCEPTION 'servicio % is inactive or does not exist', NEW.servicio_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_servicio_activo';
  END IF;

  SELECT activo INTO p_activo FROM public.profesional
    WHERE id = NEW.profesional_id AND negocio_id = NEW.negocio_id;
  IF NOT FOUND OR NOT p_activo THEN
    RAISE EXCEPTION 'profesional % is inactive or does not exist', NEW.profesional_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_profesional_activo';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profesional_servicio
    WHERE profesional_id = NEW.profesional_id
      AND servicio_id = NEW.servicio_id
      AND negocio_id = NEW.negocio_id
  ) THEN
    RAISE EXCEPTION 'profesional % does not perform servicio %', NEW.profesional_id, NEW.servicio_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_profesional_servicio';
  END IF;

  IF NEW.fin <> NEW.inicio + make_interval(mins => s.duracion_min) THEN
    RAISE EXCEPTION 'fin must be inicio + % minutes (servicio duration)', s.duracion_min
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_duracion_servicio';
  END IF;

  IF NEW.ocupado_hasta <> NEW.fin + make_interval(mins => s.margen_min) THEN
    RAISE EXCEPTION 'ocupado_hasta must be fin + % minutes (servicio margin)', s.margen_min
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_margen_servicio';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- pago: guards. Nadie con acceso directo (ni el staff como turnia_app) puede
-- inventar un pago aprobado ni cambiar el monto: ver las politicas mas abajo
-- (turnia_app solo puede pendiente -> rechazado y aprobado -> reembolso_pendiente)
-- y esta funcion (INVOKER, search_path fijado, tablas con public.).
--   INSERT: o bien estado 'pendiente' sobre un turno 'pendiente_sena' del mismo
--           negocio y monto = turno.sena_monto (turnia_app, reservarConSena); o
--           bien estado 'reembolso_pendiente' con motivo 'pago_duplicado' |
--           'monto_distinto' (un pago de MP que no pudo ser la sena del turno: se
--           guarda ya en reembolso; solo lo permite la politica de turnia_worker).
--   UPDATE: id, negocio_id, proveedor, monto y creado_at inmutables;
--           preferencia_id y link_pago se fijan una vez (solo pendiente); mp_payment_id se
--           fija una vez al pasar a aprobado (evita "ocupar" ids ajenos);
--           aprobado_at/reembolso_* se fijan una vez; turno_id solo se mueve
--           para un pago aprobado hacia un turno reservado con la misma sena
--           (reprogramar: la sena pasa al turno nuevo).
--   Estados: pendiente -> aprobado | rechazado; rechazado -> aprobado (pago
--           tardio, el horario ya se libero); aprobado -> reembolso_pendiente;
--           reembolso_pendiente -> reembolsado | reembolso_fallido;
--           reembolso_fallido -> reembolso_pendiente (reintento, solo mientras
--           reembolso_intentos < 5) | reembolsado. reembolsado es final.
--           Estas transiciones son TRANSICIONES_PAGO de @turnia/core: un test
--           compara ambas tablas.
--   reembolso_intentos: nunca baja y sube de a 1 (un intento por resultado
--           registrado); con 5 el pago queda reembolso_fallido para siempre.
-- Violaciones: check_violation (23514) con CONSTRAINT nombrada.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pago_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  -- Columnas explicitas (no SELECT *): turnia_worker no puede leer cliente_*.
  t record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Preferencia y link de pago los escribe SOLO el worker, con un UPDATE posterior: ningun
    -- INSERT (de ningun rol) puede traerlos (defensa en profundidad sobre los GRANT por columna).
    IF NEW.preferencia_id IS NOT NULL OR NEW.link_pago IS NOT NULL OR NEW.link_error IS NOT NULL THEN
      RAISE EXCEPTION 'pago cannot be inserted with preferencia_id, link_pago or link_error'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_insert_sin_link';
    END IF;
    IF NEW.estado = 'reembolso_pendiente' THEN
      IF NEW.reembolso_motivo IS NULL OR NEW.reembolso_motivo NOT IN ('pago_duplicado', 'monto_distinto') THEN
        RAISE EXCEPTION 'pago can only be inserted already refundable for pago_duplicado or monto_distinto'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_estado_inicial';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.estado <> 'pendiente' THEN
      RAISE EXCEPTION 'pago must start pendiente'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_estado_inicial';
    END IF;
    SELECT estado, sena_monto INTO t FROM public.turno WHERE id = NEW.turno_id AND negocio_id = NEW.negocio_id;
    IF NOT FOUND OR t.estado <> 'pendiente_sena' THEN
      RAISE EXCEPTION 'pago needs a pendiente_sena turno'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_turno_pendiente';
    END IF;
    IF NEW.monto <> t.sena_monto THEN
      RAISE EXCEPTION 'pago monto must equal the turno sena_monto'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_monto_turno';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.negocio_id IS DISTINCT FROM OLD.negocio_id
     OR NEW.proveedor IS DISTINCT FROM OLD.proveedor
     OR NEW.monto IS DISTINCT FROM OLD.monto
     OR NEW.creado_at IS DISTINCT FROM OLD.creado_at
     OR (OLD.preferencia_id IS NOT NULL AND NEW.preferencia_id IS DISTINCT FROM OLD.preferencia_id)
     OR (OLD.estado <> 'pendiente' AND NEW.preferencia_id IS DISTINCT FROM OLD.preferencia_id)
     -- T6: el link de pago se fija una vez, solo mientras el pago esta pendiente.
     OR (OLD.link_pago IS NOT NULL AND NEW.link_pago IS DISTINCT FROM OLD.link_pago)
     OR (OLD.estado <> 'pendiente' AND NEW.link_pago IS DISTINCT FROM OLD.link_pago)
     OR (OLD.mp_payment_id IS NOT NULL AND NEW.mp_payment_id IS DISTINCT FROM OLD.mp_payment_id)
     OR (NEW.mp_payment_id IS DISTINCT FROM OLD.mp_payment_id AND NEW.estado <> 'aprobado')
     OR (OLD.aprobado_at IS NOT NULL AND NEW.aprobado_at IS DISTINCT FROM OLD.aprobado_at)
     OR (OLD.reembolso_motivo IS NOT NULL AND NEW.reembolso_motivo IS DISTINCT FROM OLD.reembolso_motivo)
     OR (OLD.reembolso_solicitado_at IS NOT NULL
         AND NEW.reembolso_solicitado_at IS DISTINCT FROM OLD.reembolso_solicitado_at)
     OR (OLD.reembolso_id IS NOT NULL AND NEW.reembolso_id IS DISTINCT FROM OLD.reembolso_id)
     OR (OLD.reembolsado_at IS NOT NULL AND NEW.reembolsado_at IS DISTINCT FROM OLD.reembolsado_at) THEN
    RAISE EXCEPTION 'pago %: immutable column changed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_inmutable';
  END IF;

  IF NEW.turno_id IS DISTINCT FROM OLD.turno_id THEN
    IF OLD.estado <> 'aprobado' OR NEW.estado <> 'aprobado' THEN
      RAISE EXCEPTION 'pago %: turno_id moves only for an aprobado pago', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_inmutable';
    END IF;
    SELECT estado, sena_monto INTO t FROM public.turno WHERE id = NEW.turno_id AND negocio_id = NEW.negocio_id;
    IF NOT FOUND OR t.estado <> 'reservado' OR t.sena_monto <> NEW.monto THEN
      RAISE EXCEPTION 'pago %: target turno must be reservado with the same sena', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_inmutable';
    END IF;
  END IF;

  IF NEW.estado IS DISTINCT FROM OLD.estado AND NOT (
       (OLD.estado = 'pendiente' AND NEW.estado IN ('aprobado', 'rechazado'))
    OR (OLD.estado = 'rechazado' AND NEW.estado = 'aprobado')
    OR (OLD.estado = 'aprobado' AND NEW.estado = 'reembolso_pendiente')
    OR (OLD.estado = 'reembolso_pendiente' AND NEW.estado IN ('reembolsado', 'reembolso_fallido'))
    OR (OLD.estado = 'reembolso_fallido' AND NEW.estado IN ('reembolso_pendiente', 'reembolsado'))
  ) THEN
    RAISE EXCEPTION 'pago %: invalid transition % -> %', OLD.id, OLD.estado, NEW.estado
      USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_estado_transicion';
  END IF;

  -- reembolso_rechazos (rechazos definitivos de MP: rotan la clave de idempotencia del reembolso):
  -- nunca baja y sube de a 1.
  IF NEW.reembolso_rechazos < OLD.reembolso_rechazos
     OR NEW.reembolso_rechazos > OLD.reembolso_rechazos + 1 THEN
    RAISE EXCEPTION 'pago %: reembolso_rechazos only grows by one', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_reembolso_rechazos';
  END IF;

  -- Reintento de reembolso acotado: a los 5 intentos fallidos no se reintenta mas.
  IF NEW.reembolso_intentos < OLD.reembolso_intentos
     OR NEW.reembolso_intentos > OLD.reembolso_intentos + 1
     OR (OLD.estado = 'reembolso_fallido' AND NEW.estado = 'reembolso_pendiente'
         AND OLD.reembolso_intentos >= 5) THEN
    RAISE EXCEPTION 'pago %: reembolso_intentos only grows by one and caps the retries at 5', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'pago_reembolso_intentos';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER pago_validar
  BEFORE INSERT OR UPDATE ON pago
  FOR EACH ROW
  EXECUTE FUNCTION pago_validar();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- RLS (ENABLE + FORCE) y GRANTs.
-- ---------------------------------------------------------------------------
ALTER TABLE mp_cuenta ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mp_cuenta FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE pago ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE pago FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE webhook_evento ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE webhook_evento FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- mp_cuenta: SOLO los owners del negocio activo (los tokens cifrados no los
-- lee el staff: no hay politica para el, ni siquiera de SELECT) y el worker
-- (consulta pagos y renueva tokens). Otro negocio no ve nada.
GRANT SELECT, INSERT, UPDATE, DELETE ON mp_cuenta TO turnia_app;
--> statement-breakpoint
CREATE POLICY mp_cuenta_select ON mp_cuenta FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY mp_cuenta_insert ON mp_cuenta FOR INSERT TO turnia_app
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY mp_cuenta_update ON mp_cuenta FOR UPDATE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY mp_cuenta_delete ON mp_cuenta FOR DELETE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
-- Solo lo que necesita: identificar la cuenta, leer y renovar los tokens (cifrados).
GRANT SELECT (negocio_id, mp_user_id, access_token_cifrado, refresh_token_cifrado, expira_at)
  ON mp_cuenta TO turnia_worker;
--> statement-breakpoint
GRANT UPDATE (access_token_cifrado, refresh_token_cifrado, expira_at)
  ON mp_cuenta TO turnia_worker;
--> statement-breakpoint
CREATE POLICY mp_cuenta_worker_select ON mp_cuenta FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY mp_cuenta_worker_update ON mp_cuenta FOR UPDATE TO turnia_worker
  USING (true) WITH CHECK (true);
--> statement-breakpoint

-- Estado de la conexion para CUALQUIER miembro (el staff no tiene politica sobre
-- mp_cuenta y no debe ver tokens, ni cifrados): solo { conectado, conectado_at }
-- del negocio activo. SECURITY DEFINER con row_security = off (como es_miembro);
-- search_path fijado con pg_temp al final y todo calificado con public.; EXECUTE
-- solo para turnia_app. Sin contexto de tenant, o sin ser miembro del negocio
-- activo, devuelve conectado = false (no revela nada).
CREATE OR REPLACE FUNCTION public.mp_conexion_estado()
RETURNS TABLE (conectado boolean, conectado_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $$
BEGIN
  -- plpgsql (no sql): el cuerpo no se planifica al crear la funcion, asi que un migrador dueño sin
  -- BYPASSRLS puede correr la migracion (mp_cuenta tiene FORCE RLS). En ejecucion es igual que es_miembro.
  RETURN QUERY
  SELECT (c.negocio_id IS NOT NULL), c.conectado_at
  FROM (SELECT 1) AS uno
  LEFT JOIN public.mp_cuenta AS c
    ON c.negocio_id = public.app_setting_uuid('app.negocio_id')
   AND public.es_miembro(c.negocio_id);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.mp_conexion_estado() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.mp_conexion_estado() TO turnia_app;
--> statement-breakpoint

-- pago: cualquier miembro lee e inserta (el staff reserva); turnia_app solo
-- puede mover pendiente -> rechazado (cancelar un pendiente_sena) y aprobado ->
-- reembolso_pendiente (cancelar con pago) y trasladar el pago a un turno
-- reprogramado. NUNCA aprobar ni tocar mp_payment_id/monto
-- (column grants + politicas + trigger pago_validar). Sin DELETE.
-- INSERT solo de las tres columnas que reservarConSena necesita (estado nace 'pendiente'): ni
-- preferencia_id, link_pago, link_error, mp_payment_id ni reembolso_* (nadie con turnia_app planta
-- un link de pago ajeno). UPDATE sin preferencia_id: las preferencias las crea el worker.
-- Un INSERT de drizzle nombra TODAS las columnas (DEFAULT) y falla con 42501: usar columnas explicitas.
GRANT SELECT ON pago TO turnia_app;
--> statement-breakpoint
GRANT INSERT (negocio_id, turno_id, monto) ON pago TO turnia_app;
--> statement-breakpoint
GRANT UPDATE (estado, turno_id, reembolso_motivo, reembolso_solicitado_at, actualizado_at)
  ON pago TO turnia_app;
--> statement-breakpoint
CREATE POLICY pago_select ON pago FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY pago_insert ON pago FOR INSERT TO turnia_app
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id)
              AND estado = 'pendiente');
--> statement-breakpoint
CREATE POLICY pago_update ON pago FOR UPDATE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id)
         AND estado IN ('pendiente', 'aprobado'))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id)
              AND estado IN ('pendiente', 'aprobado', 'rechazado', 'reembolso_pendiente'));
--> statement-breakpoint
-- 'aprobado' figura en el WITH CHECK solo para que trasladar el pago (turno_id,
-- aprobado -> aprobado) pase. turnia_app NO puede aprobar un pago pendiente:
-- mp_payment_id y aprobado_at no figuran en su column grant y
-- pago_aprobado_check exige ambos en un pago aprobado (23514).
-- Worker: confirma (pendiente | rechazado -> aprobado), rechaza al vencer y
-- registra y reintenta reembolsos, y (T6) guarda preferencia_id + link_pago, o el
-- link_error cuando no hay link; ni monto, ni turno, ni negocio. turnia_app NO tiene
-- GRANT sobre link_pago/link_error: el link que ve el cliente solo lo escribe el worker.
-- INSERT: solo pagos que nacen ya en reembolso (pago_duplicado / monto_distinto,
-- ver la politica pago_worker_insert); jamas un pendiente ni un aprobado.
GRANT SELECT, UPDATE (estado, mp_payment_id, aprobado_at, reembolso_id, reembolso_motivo,
                      reembolso_solicitado_at, reembolsado_at, reembolso_intentos,
                      reembolso_rechazos, ultimo_error, actualizado_at, preferencia_id, link_pago, link_error)
  ON pago TO turnia_worker;
--> statement-breakpoint
GRANT INSERT (negocio_id, turno_id, monto, estado, mp_payment_id, aprobado_at,
              reembolso_motivo, reembolso_solicitado_at, actualizado_at)
  ON pago TO turnia_worker;
--> statement-breakpoint
CREATE POLICY pago_worker_insert ON pago FOR INSERT TO turnia_worker
  WITH CHECK (estado = 'reembolso_pendiente'
              AND reembolso_motivo IN ('pago_duplicado', 'monto_distinto'));
--> statement-breakpoint
CREATE POLICY pago_worker_select ON pago FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY pago_worker_update ON pago FOR UPDATE TO turnia_worker
  USING (true) WITH CHECK (true);
--> statement-breakpoint

-- turno: el worker confirma (pendiente_sena -> reservado) y vence/cancela. Lee
-- SOLO las columnas que necesita: NO cliente_nombre ni cliente_telefono (datos
-- personales; si un job necesita avisar al cliente, se agregan entonces) ni precio,
-- created_at u ocupado_hasta. `SELECT *` sobre turno falla (42501) para el worker.
GRANT SELECT (id, negocio_id, profesional_id, servicio_id, inicio, fin, estado, sena_monto,
              vence_at, cancelado_at)
  ON turno TO turnia_worker;
--> statement-breakpoint
GRANT UPDATE (estado, cancelado_at, vence_at) ON turno TO turnia_worker;
--> statement-breakpoint
CREATE POLICY turno_worker_select ON turno FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY turno_worker_update ON turno FOR UPDATE TO turnia_worker
  USING (true) WITH CHECK (true);
--> statement-breakpoint

-- T6: el worker arma la preferencia (titulo "Sena: <servicio> en <negocio>"): lee
-- SOLO los nombres de negocio y servicio, nada mas.
GRANT SELECT (id, nombre) ON negocio TO turnia_worker;
--> statement-breakpoint
GRANT SELECT (id, nombre) ON servicio TO turnia_worker;
--> statement-breakpoint
CREATE POLICY negocio_worker_select ON negocio FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY servicio_worker_select ON servicio FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint

-- webhook_evento: global, solo turnia_worker. turnia_app no tiene GRANT ni politica.
-- fallido_at / reproceso_* / abandonado_at: un evento cuyos reintentos se agotaron queda "fallido"
-- (no final) y la reconciliacion lo reintenta con backoff hasta 72 h.
GRANT SELECT, INSERT, UPDATE (procesado_at, resultado, fallido_at, reproceso_intentos,
                              reproceso_proximo_at, abandonado_at)
  ON webhook_evento TO turnia_worker;
--> statement-breakpoint
CREATE POLICY webhook_evento_worker_select ON webhook_evento FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY webhook_evento_worker_insert ON webhook_evento FOR INSERT TO turnia_worker WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY webhook_evento_worker_update ON webhook_evento FOR UPDATE TO turnia_worker
  USING (true) WITH CHECK (true);
