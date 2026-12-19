-- Auth role for Better Auth (T6). Better Auth looks up usuarios by email and
-- manages sessions/accounts/verification tokens without any tenant context
-- (no app.usuario_id / app.negocio_id set), so it cannot use `turnia_app`'s
-- policies. `turnia_auth` is a separate NOLOGIN role, scoped to exactly what
-- the auth server needs: it must never get BYPASSRLS or superuser, and the
-- auth tables (session/account/verification) must stay unreachable by
-- `turnia_app` entirely (no GRANT, and RLS forced with no PUBLIC policy).
--
-- The real login role used by the auth server is created out-of-band (see
-- packages/db/README.md) and granted this role; no passwords in the repo.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'turnia_auth') THEN
    CREATE ROLE turnia_auth NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO turnia_auth;

-- usuario: turnia_auth needs to find users by email (login, password reset,
-- magic link) and create/update them (signup, email verification, profile
-- fields Better Auth owns). No DELETE: account deletion is out of scope.
GRANT SELECT, INSERT, UPDATE ON usuario TO turnia_auth;

GRANT SELECT, INSERT, UPDATE, DELETE ON session TO turnia_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON account TO turnia_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON verification TO turnia_auth;

ALTER TABLE session ENABLE ROW LEVEL SECURITY;
ALTER TABLE session FORCE ROW LEVEL SECURITY;
ALTER TABLE account ENABLE ROW LEVEL SECURITY;
ALTER TABLE account FORCE ROW LEVEL SECURITY;
ALTER TABLE verification ENABLE ROW LEVEL SECURITY;
ALTER TABLE verification FORCE ROW LEVEL SECURITY;

-- Policies scoped `TO turnia_auth` only: with no PUBLIC policy on these
-- tables, every other role (including turnia_app, which also has no GRANT
-- on them at all) gets zero rows, not just a permission error at the GRANT
-- level but a second, independent barrier at the RLS level.
CREATE POLICY turnia_auth_session_all ON session
  FOR ALL TO turnia_auth USING (true) WITH CHECK (true);

CREATE POLICY turnia_auth_account_all ON account
  FOR ALL TO turnia_auth USING (true) WITH CHECK (true);

CREATE POLICY turnia_auth_verification_all ON verification
  FOR ALL TO turnia_auth USING (true) WITH CHECK (true);

-- usuario already has FORCE RLS with PUBLIC policies scoped to the active
-- tenant context (app.usuario_id), which turnia_auth never sets. Postgres
-- OR's multiple permissive policies together for the same command, so these
-- turnia_auth-scoped policies add the access it needs without touching the
-- existing turnia_app-facing policies from 0001/0002.
CREATE POLICY turnia_auth_usuario_select ON usuario
  FOR SELECT TO turnia_auth USING (true);

CREATE POLICY turnia_auth_usuario_insert ON usuario
  FOR INSERT TO turnia_auth WITH CHECK (true);

CREATE POLICY turnia_auth_usuario_update ON usuario
  FOR UPDATE TO turnia_auth USING (true) WITH CHECK (true);
