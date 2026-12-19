-- Custom SQL migration file, put your code below! --

-- Application role: no login, no superuser, cannot bypass RLS. The real
-- login role used by the app is created out-of-band (see packages/db/README.md)
-- and granted this role; no passwords live in migrations or in the repo.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'turnia_app') THEN
    CREATE ROLE turnia_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO turnia_app;

GRANT SELECT, INSERT, UPDATE ON usuario TO turnia_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON membresia TO turnia_app;
-- No INSERT: negocio creation only goes through crear_negocio() below.
GRANT SELECT, UPDATE, DELETE ON negocio TO turnia_app;

-- Once a custom GUC like app.negocio_id has been set at least once in a
-- session, current_setting(name, true) resets to '' (not NULL) after the
-- transaction that set it ends, so a bare ::uuid cast can raise an error
-- instead of yielding "no tenant". This helper normalizes that case to NULL.
CREATE OR REPLACE FUNCTION app_setting_uuid(p_name text)
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT nullif(current_setting(p_name, true), '')::uuid;
$$;

REVOKE ALL ON FUNCTION app_setting_uuid(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_setting_uuid(text) TO turnia_app;

-- SECURITY DEFINER helpers so policies can check membership/ownership without
-- recursive RLS evaluation between negocio and membresia. row_security = off
-- disables RLS enforcement for the duration of the function call (allowed
-- because the function runs as its owner, who owns the tables).
CREATE OR REPLACE FUNCTION es_miembro(p_negocio_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
  SELECT EXISTS (
    SELECT 1 FROM membresia
    WHERE negocio_id = p_negocio_id
      AND usuario_id = app_setting_uuid('app.usuario_id')
  );
$$;

CREATE OR REPLACE FUNCTION es_owner(p_negocio_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
  SELECT EXISTS (
    SELECT 1 FROM membresia
    WHERE negocio_id = p_negocio_id
      AND usuario_id = app_setting_uuid('app.usuario_id')
      AND rol = 'owner'
  );
$$;

REVOKE ALL ON FUNCTION es_miembro(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION es_miembro(uuid) TO turnia_app;

REVOKE ALL ON FUNCTION es_owner(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION es_owner(uuid) TO turnia_app;

-- Business creation is atomic (negocio + owner membresia) and requires an
-- authenticated usuario; it is the only way turnia_app can create a negocio.
CREATE OR REPLACE FUNCTION crear_negocio(nombre text, rubro text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
DECLARE
  v_usuario_id uuid;
  v_negocio_id uuid;
BEGIN
  v_usuario_id := app_setting_uuid('app.usuario_id');
  IF v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'app.usuario_id must be set to create a negocio';
  END IF;

  INSERT INTO negocio (nombre, rubro) VALUES (crear_negocio.nombre, crear_negocio.rubro)
  RETURNING id INTO v_negocio_id;

  INSERT INTO membresia (usuario_id, negocio_id, rol) VALUES (v_usuario_id, v_negocio_id, 'owner');

  RETURN v_negocio_id;
END;
$$;

REVOKE ALL ON FUNCTION crear_negocio(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crear_negocio(text, text) TO turnia_app;

ALTER TABLE usuario ENABLE ROW LEVEL SECURITY;
ALTER TABLE usuario FORCE ROW LEVEL SECURITY;
ALTER TABLE negocio ENABLE ROW LEVEL SECURITY;
ALTER TABLE negocio FORCE ROW LEVEL SECURITY;
ALTER TABLE membresia ENABLE ROW LEVEL SECURITY;
ALTER TABLE membresia FORCE ROW LEVEL SECURITY;

-- usuario: global table, but turnia_app can only see/update its own row.
-- Signup (INSERT) is allowed before app.usuario_id exists.
CREATE POLICY usuario_select ON usuario
  FOR SELECT
  USING (id = app_setting_uuid('app.usuario_id'));

CREATE POLICY usuario_insert ON usuario
  FOR INSERT
  WITH CHECK (true);

CREATE POLICY usuario_update ON usuario
  FOR UPDATE
  USING (id = app_setting_uuid('app.usuario_id'))
  WITH CHECK (id = app_setting_uuid('app.usuario_id'));

-- negocio: visible only to members of that negocio (regardless of which
-- tenant is active); only an owner of the active tenant can update/delete;
-- no INSERT policy (and no INSERT grant). Membership must never be OR-ed
-- away by the active-tenant check, or any usuario could read a negocio
-- they don't belong to just by setting app.negocio_id to it.
CREATE POLICY negocio_select ON negocio
  FOR SELECT
  USING (es_miembro(id));

CREATE POLICY negocio_update ON negocio
  FOR UPDATE
  USING (id = app_setting_uuid('app.negocio_id') AND es_owner(id))
  WITH CHECK (id = app_setting_uuid('app.negocio_id') AND es_owner(id));

CREATE POLICY negocio_delete ON negocio
  FOR DELETE
  USING (id = app_setting_uuid('app.negocio_id') AND es_owner(id));

-- membresia: visible to members of the active tenant (not merely anyone who
-- set app.negocio_id to it) or rows about the current usuario; only the
-- owner of the active tenant can manage members, and only within that
-- tenant (can't add/remove members of other negocios).
CREATE POLICY membresia_select ON membresia
  FOR SELECT
  USING (
    (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id))
    OR usuario_id = app_setting_uuid('app.usuario_id')
  );

CREATE POLICY membresia_insert ON membresia
  FOR INSERT
  WITH CHECK (
    negocio_id = app_setting_uuid('app.negocio_id')
    AND es_owner(negocio_id)
  );

CREATE POLICY membresia_update ON membresia
  FOR UPDATE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));

CREATE POLICY membresia_delete ON membresia
  FOR DELETE
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
