-- Fix: SELECT on negocio/membresia must require membership of the acting
-- usuario. 0001 OR-ed an "active tenant" check (id = app.negocio_id) that let
-- any usuario read a negocio, and its member list, just by setting
-- app.negocio_id to it. Membership is now mandatory on every read path.

DROP POLICY IF EXISTS negocio_select ON negocio;
--> statement-breakpoint
CREATE POLICY negocio_select ON negocio
  FOR SELECT
  USING (es_miembro(id));
--> statement-breakpoint
DROP POLICY IF EXISTS membresia_select ON membresia;
--> statement-breakpoint
CREATE POLICY membresia_select ON membresia
  FOR SELECT
  USING (
    (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id))
    OR usuario_id = app_setting_uuid('app.usuario_id')
  );
