-- Fase 2 (T5): the database enforces the booking invariants, so a bug in app
-- code (or a staff member with direct access as turnia_app) cannot bypass them.
-- Closes the T2 verifier advisories "fin/ocupado_hasta not tied to the
-- servicio's duration and margin / to profesional_servicio" and "staff can edit
-- the precio/sena snapshots".
--
-- Why a plain (SECURITY INVOKER) trigger and not SECURITY DEFINER: every table
-- has FORCE ROW LEVEL SECURITY, so a definer function owned by the table owner
-- would be subject to the same policies anyway (row_security = off only helps
-- superusers/BYPASSRLS roles), and it would add a privilege-escalation surface.
-- Running as the caller is enough: turnia_app reads servicio/profesional/
-- profesional_servicio of the ACTIVE tenant, which is the only negocio a turno
-- may belong to (turno RLS + composite FKs). If the active tenant cannot see the
-- servicio, the insert fails closed.
--
-- Name resolution is hardened against a caller who creates TEMP tables named
-- like ours (PostgreSQL searches pg_temp FIRST unless it is listed explicitly):
-- every table is schema-qualified (public.servicio, ...) and search_path is
-- pinned to pg_catalog, public, pg_temp, with pg_temp LAST so temporary objects
-- can never shadow functions or operators either. Qualification alone makes the
-- tables immune; the search_path covers the rest of the body.
--
-- All violations raise check_violation (23514) with a named constraint:
--   turno_duracion_servicio   fin - inicio <> servicio.duracion_min
--   turno_margen_servicio     ocupado_hasta <> fin + servicio.margen_min
--   turno_servicio_activo     servicio inactive or not visible (on INSERT)
--   turno_profesional_activo  profesional inactive or not visible (on INSERT)
--   turno_profesional_servicio  profesional does not perform the servicio (INSERT)
--   turno_inmutable           UPDATE of anything but estado / cancelado_at
--   turno_estado_transicion   estado changes other than reservado -> cancelado
--                             (cancelado_at required) / completado / ausente
--
-- precio / sena_monto are snapshots (the servicio price may change later, and a
-- reprogrammed turno keeps the original ones), so they are NOT compared to the
-- servicio on INSERT; they are frozen on UPDATE instead, together with every
-- other column except estado and cancelado_at. Rescheduling is cancel + insert.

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
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'turno %: only estado and cancelado_at can change', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_inmutable';
    END IF;
    -- State machine: only reservado -> cancelado | completado | ausente. A
    -- cancelado turno cannot be reactivated, and cancelado_at is set exactly
    -- when (and only when) the turno is cancelled.
    IF NEW.estado IS DISTINCT FROM OLD.estado THEN
      IF OLD.estado <> 'reservado' THEN
        RAISE EXCEPTION 'turno %: % is final', OLD.id, OLD.estado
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
CREATE TRIGGER turno_validar
  BEFORE INSERT OR UPDATE ON turno
  FOR EACH ROW
  EXECUTE FUNCTION turno_validar();
--> statement-breakpoint

-- A seña never exceeds the price (calcularSena caps it). Defence in depth for
-- the snapshot columns.
ALTER TABLE turno
  ADD CONSTRAINT turno_sena_le_precio_check CHECK (sena_monto <= precio);
