-- Bootstrap de roles y permisos de Postgres para Turnia (se corre UNA vez por base, y se puede repetir).
--
-- Quién lo corre: un rol administrador (el superusuario del Postgres administrado, p. ej. `postgres` en
-- Coolify), conectado a la base de Turnia. Requiere psql >= 15 (usa \getenv) y un servidor >= 15 (el esquema
-- `public` pertenece al dueño de la base, y la FK `ON DELETE SET NULL (columna)` pide 15+).
--
-- Los passwords NO están en este archivo ni en la línea de comandos: se leen de variables de entorno del
-- proceso psql (TURNIA_MIGRATOR_PASSWORD, TURNIA_APP_PASSWORD, TURNIA_AUTH_PASSWORD, TURNIA_WORKER_PASSWORD,
-- TURNIA_BOT_PASSWORD). Ver docs/DEPLOY.md.
--
--   export TURNIA_MIGRATOR_PASSWORD=... TURNIA_APP_PASSWORD=... TURNIA_AUTH_PASSWORD=... \
--          TURNIA_WORKER_PASSWORD=... TURNIA_BOT_PASSWORD=...
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/scripts/bootstrap-roles.sql
--
-- Variables psql opcionales (-v nombre=valor); por defecto:
--   db              = la base a la que está conectado psql (si se pasa, debe ser esa misma)
--   migrator_login  = turnia_migrator     dueño del esquema; lo usa `db:migrate:prod` (MIGRATOR_DATABASE_URL)
--   app_login       = turnia_app_login    DATABASE_URL de apps/web   (GRANT turnia_app)
--   auth_login      = turnia_auth_login   AUTH_DATABASE_URL de apps/web (GRANT turnia_auth)
--   worker_login    = turnia_worker_login WORKER_DATABASE_URL de apps/worker (GRANT turnia_worker)
--   bot_login       = turnia_bot_login    BOT_DATABASE_URL de apps/worker (GRANT turnia_app: el bot corre el motor de
--                                         turnos bajo RLS como el usuario Bot del negocio)

\set ON_ERROR_STOP on

\if :{?db}
\else
  SELECT current_database() AS db \gset
\endif
\if :{?migrator_login}
\else
  \set migrator_login turnia_migrator
\endif
\if :{?app_login}
\else
  \set app_login turnia_app_login
\endif
\if :{?auth_login}
\else
  \set auth_login turnia_auth_login
\endif
\if :{?worker_login}
\else
  \set worker_login turnia_worker_login
\endif
\if :{?bot_login}
\else
  \set bot_login turnia_bot_login
\endif

\getenv migrator_password TURNIA_MIGRATOR_PASSWORD
\getenv app_password TURNIA_APP_PASSWORD
\getenv auth_password TURNIA_AUTH_PASSWORD
\getenv worker_password TURNIA_WORKER_PASSWORD
\getenv bot_password TURNIA_BOT_PASSWORD

-- Falla cerrado: sin los cinco passwords (no vacíos), la base de destino correcta y un servidor 15+ no se toca nada.
-- (Un nombre de variable de entorno ausente deja la variable psql sin definir; lo tratamos como vacío.)
\if :{?migrator_password}
\else
  \set migrator_password ''
\endif
\if :{?app_password}
\else
  \set app_password ''
\endif
\if :{?auth_password}
\else
  \set auth_password ''
\endif
\if :{?worker_password}
\else
  \set worker_password ''
\endif
\if :{?bot_password}
\else
  \set bot_password ''
\endif

SELECT (:'migrator_password' = '' OR :'app_password' = '' OR :'auth_password' = ''
        OR :'worker_password' = '' OR :'bot_password' = '') AS faltan_passwords,
       (:'db' <> current_database()) AS otra_base,
       (current_setting('server_version_num')::int < 150000) AS servidor_viejo,
       (:'migrator_login' IN (:'app_login', :'auth_login', :'worker_login', :'bot_login')
        OR :'app_login' IN (:'auth_login', :'worker_login', :'bot_login')
        OR :'auth_login' IN (:'worker_login', :'bot_login')
        OR :'worker_login' = :'bot_login') AS logins_repetidos \gset

\if :faltan_passwords
  DO $$ BEGIN RAISE EXCEPTION 'Faltan passwords: definí TURNIA_MIGRATOR_PASSWORD, TURNIA_APP_PASSWORD, TURNIA_AUTH_PASSWORD, TURNIA_WORKER_PASSWORD y TURNIA_BOT_PASSWORD (no vacíos) en el entorno de psql'; END $$;
\endif
\if :otra_base
  DO $$ BEGIN RAISE EXCEPTION 'La variable db no coincide con la base a la que está conectado psql'; END $$;
\endif
\if :servidor_viejo
  DO $$ BEGIN RAISE EXCEPTION 'Turnia requiere PostgreSQL 15 o superior'; END $$;
\endif
\if :logins_repetidos
  DO $$ BEGIN RAISE EXCEPTION 'Los cinco logins deben ser roles distintos (migrador, app, auth, worker y bot)'; END $$;
\endif

-- 1) Roles de grupo que usan las migraciones (NOLOGIN, sin privilegios de administración, sin BYPASSRLS).
--    Las migraciones también los crean si faltan, pero eso exigiría CREATEROLE al migrador: acá los creamos
--    nosotros y el migrador no necesita ese privilegio.
SELECT format('CREATE ROLE %I', r)
  FROM unnest(ARRAY['turnia_app', 'turnia_auth', 'turnia_worker']) AS r
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec
ALTER ROLE turnia_app    NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
ALTER ROLE turnia_auth   NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
ALTER ROLE turnia_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;

-- 2) Roles de login. Se crean si faltan y SIEMPRE se reafirman sus atributos y su password (así volver a correr
--    el script también rota passwords y deshace cambios manuales de atributos). Ninguno es superusuario ni puede
--    crear roles/bases. Los de runtime (app, auth, worker, bot) son además NOBYPASSRLS: la seguridad entre
--    negocios depende de eso.
--    El MIGRADOR sí lleva BYPASSRLS (y nada más): la migración 0009 siembra los feriados en una tabla con
--    FORCE ROW LEVEL SECURITY y sin política de escritura ("escribible solo por el migrador", 0008), que solo
--    un rol que saltea RLS puede llenar. Nunca se usa en runtime: solo en el job `migrate`.
SELECT format('CREATE ROLE %I LOGIN', r)
  FROM unnest(ARRAY[:'migrator_login', :'app_login', :'auth_login', :'worker_login', :'bot_login']) AS r
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec
ALTER ROLE :"migrator_login" WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS    NOREPLICATION PASSWORD :'migrator_password';
ALTER ROLE :"app_login"      WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD :'app_password';
ALTER ROLE :"auth_login"     WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD :'auth_password';
ALTER ROLE :"worker_login"   WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD :'worker_password';
ALTER ROLE :"bot_login"      WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD :'bot_password';

-- 3) Membresías: cada login recibe SOLO su rol de grupo. El REVOKE previo deshace membresías cruzadas viejas
--    (inofensivo si no existen: solo avisa).
REVOKE turnia_auth, turnia_worker FROM :"app_login", :"bot_login";
REVOKE turnia_app, turnia_worker FROM :"auth_login";
REVOKE turnia_app, turnia_auth FROM :"worker_login";
REVOKE turnia_app, turnia_auth, turnia_worker FROM :"migrator_login";
GRANT turnia_app    TO :"app_login";
GRANT turnia_auth   TO :"auth_login";
GRANT turnia_worker TO :"worker_login";
GRANT turnia_app    TO :"bot_login";

-- 4) El migrador es dueño de la base (de ahí: `CREATE` sobre ella, que es lo que hace falta para
--    `CREATE EXTENSION btree_gist` —extensión *trusted* desde PG13— y para el esquema `drizzle`; y dueño de
--    `public`, que en PG15+ es de `pg_database_owner`). Todo lo que migre (tablas, tipos enum, funciones) queda
--    a su nombre, que es lo que las migraciones asumen (RLS FORCE, funciones SECURITY DEFINER).
--    Hay que correr este script ANTES de la primera migración: lo ya creado por otro rol no cambia de dueño.
ALTER DATABASE :"db" OWNER TO :"migrator_login";

-- 5) Endurecimiento de la base: nadie sin permiso explícito crea tablas temporales (el trigger de turnos se
--    protege de `pg_temp`, ver packages/db/README.md) ni objetos en `public`.
REVOKE TEMPORARY ON DATABASE :"db" FROM PUBLIC;
REVOKE CREATE ON DATABASE :"db" FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- 6) Verificación: si algo no quedó como debe, el script falla.
SELECT EXISTS (
         SELECT 1 FROM pg_roles
          WHERE (rolname IN (:'app_login', :'auth_login', :'worker_login', :'bot_login',
                             'turnia_app', 'turnia_auth', 'turnia_worker') AND rolbypassrls)
             OR (rolname IN (:'migrator_login', :'app_login', :'auth_login', :'worker_login', :'bot_login',
                             'turnia_app', 'turnia_auth', 'turnia_worker')
                 AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication))
       ) AS roles_con_privilegios,
       EXISTS (
         SELECT 1 FROM pg_database d, aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
          WHERE d.datname = :'db' AND a.grantee = 0 AND a.privilege_type IN ('TEMPORARY', 'CREATE')
       ) AS base_abierta \gset
\if :roles_con_privilegios
  DO $$ BEGIN RAISE EXCEPTION 'Algún rol de Turnia quedó con SUPERUSER/CREATEROLE/CREATEDB/REPLICATION, o un rol de runtime con BYPASSRLS'; END $$;
\endif
\if :base_abierta
  DO $$ BEGIN RAISE EXCEPTION 'PUBLIC conserva TEMPORARY o CREATE sobre la base'; END $$;
\endif

\echo 'bootstrap-roles: OK (roles de grupo, 5 logins, base propiedad del migrador, TEMPORARY revocado a PUBLIC)'
