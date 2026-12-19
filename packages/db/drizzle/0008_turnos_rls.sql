-- Fase 2 (T2): RLS (ENABLE + FORCE) on every turnos table, same pattern as
-- 0001/0002: turnia_app only reaches rows of the ACTIVE tenant
-- (app.negocio_id) of which the usuario (app.usuario_id) is a member, checked
-- with the SECURITY DEFINER helpers es_miembro()/es_owner(). One policy per
-- command (policies are OR-ed, so a FOR ALL policy would widen SELECT).
--
--   * Reads: any member (owner or staff).
--   * Configuration (config_turnos, servicio, profesional, profesional_servicio,
--     franja_horaria, bloqueo): writes only by an owner of the active tenant.
--   * turno: members (staff can book) may INSERT/UPDATE; there is no DELETE
--     grant: cancelling is an UPDATE of estado.
--   * feriado: global; readable by turnia_app, writable only by the migrator.
-- The composite FKs added in 0006/0007 hold even for the table owner, so a
-- row can never reference another negocio's profesional/servicio.

GRANT SELECT, INSERT, UPDATE, DELETE ON
  config_turnos, servicio, profesional, profesional_servicio, franja_horaria, bloqueo
  TO turnia_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON turno TO turnia_app;
--> statement-breakpoint
GRANT SELECT ON feriado TO turnia_app;
--> statement-breakpoint

ALTER TABLE config_turnos ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE config_turnos FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE servicio ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE servicio FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE profesional ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE profesional FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE profesional_servicio ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE profesional_servicio FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE franja_horaria ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE franja_horaria FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE bloqueo ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE bloqueo FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE turno ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE turno FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE feriado ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE feriado FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

CREATE POLICY feriado_select ON feriado FOR SELECT USING (true);
--> statement-breakpoint

-- Configuration tables: members read, owners write.
CREATE POLICY config_turnos_select ON config_turnos FOR SELECT
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY config_turnos_insert ON config_turnos FOR INSERT
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY config_turnos_update ON config_turnos FOR UPDATE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY config_turnos_delete ON config_turnos FOR DELETE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint

CREATE POLICY servicio_select ON servicio FOR SELECT
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY servicio_insert ON servicio FOR INSERT
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY servicio_update ON servicio FOR UPDATE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY servicio_delete ON servicio FOR DELETE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint

CREATE POLICY profesional_select ON profesional FOR SELECT
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY profesional_insert ON profesional FOR INSERT
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY profesional_update ON profesional FOR UPDATE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY profesional_delete ON profesional FOR DELETE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint

CREATE POLICY profesional_servicio_select ON profesional_servicio FOR SELECT
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY profesional_servicio_insert ON profesional_servicio FOR INSERT
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY profesional_servicio_update ON profesional_servicio FOR UPDATE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY profesional_servicio_delete ON profesional_servicio FOR DELETE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint

CREATE POLICY franja_horaria_select ON franja_horaria FOR SELECT
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY franja_horaria_insert ON franja_horaria FOR INSERT
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY franja_horaria_update ON franja_horaria FOR UPDATE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY franja_horaria_delete ON franja_horaria FOR DELETE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint

CREATE POLICY bloqueo_select ON bloqueo FOR SELECT
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY bloqueo_insert ON bloqueo FOR INSERT
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY bloqueo_update ON bloqueo FOR UPDATE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY bloqueo_delete ON bloqueo FOR DELETE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint

-- turno: any member of the active tenant reads, books and updates (cancel,
-- reschedule, complete). No DELETE policy and no DELETE grant.
CREATE POLICY turno_select ON turno FOR SELECT
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY turno_insert ON turno FOR INSERT
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY turno_update ON turno FOR UPDATE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
