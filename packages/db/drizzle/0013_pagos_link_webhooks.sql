ALTER TABLE "pago" ADD COLUMN "link_pago" text;--> statement-breakpoint
ALTER TABLE "pago" ADD COLUMN "link_error" text;--> statement-breakpoint
ALTER TABLE "pago" ADD COLUMN "reembolso_rechazos" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD COLUMN "payment_id" text;--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD COLUMN "mp_user_id" text;--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD COLUMN "fallido_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD COLUMN "reproceso_intentos" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD COLUMN "reproceso_proximo_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD COLUMN "abandonado_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "webhook_evento_fallido_idx" ON "webhook_evento" USING btree ("reproceso_proximo_at") WHERE "webhook_evento"."fallido_at" IS NOT NULL AND "webhook_evento"."procesado_at" IS NULL;--> statement-breakpoint
ALTER TABLE "pago" ADD CONSTRAINT "pago_reembolso_rechazos_check" CHECK ("pago"."reembolso_rechazos" >= 0 AND "pago"."reembolso_rechazos" <= "pago"."reembolso_intentos");--> statement-breakpoint
ALTER TABLE "pago" ADD CONSTRAINT "pago_link_check" CHECK ("pago"."link_pago" IS NULL OR ("pago"."link_pago" ~ '^https://[^/@[:space:]]+(/[^[:space:]]*)?$' AND length("pago"."link_pago") <= 2048));--> statement-breakpoint
ALTER TABLE "pago" ADD CONSTRAINT "pago_link_consistente_check" CHECK ("pago"."link_pago" IS NULL OR ("pago"."preferencia_id" IS NOT NULL AND "pago"."link_error" IS NULL));--> statement-breakpoint
ALTER TABLE "pago" ADD CONSTRAINT "pago_link_error_check" CHECK (length("pago"."link_error") <= 100);--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD CONSTRAINT "webhook_evento_payment_id_check" CHECK ("webhook_evento"."payment_id" IS NULL OR "webhook_evento"."payment_id" ~ '^[A-Za-z0-9_-]{1,64}$');--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD CONSTRAINT "webhook_evento_user_id_check" CHECK ("webhook_evento"."mp_user_id" IS NULL OR "webhook_evento"."mp_user_id" ~ '^[0-9]{1,20}$');--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD CONSTRAINT "webhook_evento_estado_check" CHECK ("webhook_evento"."procesado_at" IS NULL OR "webhook_evento"."fallido_at" IS NULL);--> statement-breakpoint
ALTER TABLE "webhook_evento" ADD CONSTRAINT "webhook_evento_reproceso_check" CHECK ("webhook_evento"."reproceso_intentos" >= 0);
-- ---------------------------------------------------------------------------
-- 0013: cambios de la Fase 4 · T6 posteriores a la 0012 ya publicada (mergeada a main).
-- Una migracion publicada es inmutable: una base que ya aplico la 0012 de main llega aca
-- por UPGRADE. Las columnas nuevas son NULL o tienen DEFAULT constante (0), asi que las
-- filas existentes (pagos, turnos, webhook_evento) se conservan y quedan rellenadas.
-- ---------------------------------------------------------------------------

-- pago_validar() (reemplazo; mismo SET search_path = pg_catalog, public, pg_temp que la 0012):
--   INSERT: nadie inserta preferencia_id / link_pago / link_error (pago_insert_sin_link).
--   UPDATE: link_pago se fija una vez, solo con el pago pendiente; reembolso_rechazos sube de a 1.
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

-- Estado de la conexion de Mercado Pago para cualquier miembro (sin tokens): ver la 0012 de
-- la rama T6. SECURITY DEFINER con row_security = off; search_path con pg_temp al final;
-- EXECUTE solo para turnia_app.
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

-- turnia_app: INSERT solo de las tres columnas que reservarConSena necesita y UPDATE sin
-- preferencia_id (las preferencias y el link los escribe solo el worker).
REVOKE INSERT ON pago FROM turnia_app;
--> statement-breakpoint
GRANT INSERT (negocio_id, turno_id, monto) ON pago TO turnia_app;
--> statement-breakpoint
REVOKE UPDATE (preferencia_id) ON pago FROM turnia_app;
--> statement-breakpoint

-- turnia_worker: guarda preferencia_id + link_pago / link_error y cuenta los rechazos de reembolso.
GRANT UPDATE (reembolso_rechazos, preferencia_id, link_pago, link_error) ON pago TO turnia_worker;
--> statement-breakpoint

-- El worker arma el titulo de la preferencia: lee SOLO los nombres de negocio y servicio.
GRANT SELECT (id, nombre) ON negocio TO turnia_worker;
--> statement-breakpoint
GRANT SELECT (id, nombre) ON servicio TO turnia_worker;
--> statement-breakpoint
CREATE POLICY negocio_worker_select ON negocio FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY servicio_worker_select ON servicio FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint

-- webhook_evento: reconciliacion de eventos fallidos (no finales) con backoff.
GRANT UPDATE (fallido_at, reproceso_intentos, reproceso_proximo_at, abandonado_at)
  ON webhook_evento TO turnia_worker;
