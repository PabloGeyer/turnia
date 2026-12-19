# @turnia/db

Esquema de base de datos (Drizzle ORM + PostgreSQL) y migraciones para Turnia.

## Desarrollo local

Levantar Postgres y Redis con docker compose desde la raíz del repo:

```sh
docker compose up -d --wait
```

Postgres queda en `localhost:5432` (db/usuario/contraseña: `turnia`, son credenciales de desarrollo,
nunca secretos reales). Redis queda en `localhost:6379`.

## Variable de entorno

`DATABASE_URL`: cadena de conexión de Postgres.

- Si no está definida y `NODE_ENV !== "production"`, se usa por defecto
  `postgres://turnia:turnia@localhost:5432/turnia` (la base del docker compose local).
- En producción (`NODE_ENV=production`) es obligatoria: si falta, `getDatabaseUrl()` lanza un error.

No se usan archivos `.env*` en este paquete; configurar la variable en el entorno de ejecución.

## Aislamiento multi-tenant (RLS)

Las tablas `negocio`, `membresia` y `usuario` tienen Row Level Security (`ENABLE` +
`FORCE`), de forma que ni siquiera el dueño de las tablas (el rol de las
migraciones) puede saltearse las políticas. El contexto del tenant se setea
por transacción con `set_config('app.usuario_id', ...)` y
`set_config('app.negocio_id', ...)` (parámetros bindeados, nunca interpolación
de strings) usando los helpers `withTenant` y `withUsuario` de `src/tenant.ts`.
Fuera de una transacción con ese contexto, las consultas no devuelven filas
(fail closed).

La migración `0001_rls_multi_tenant.sql` crea el rol `turnia_app`
(`NOLOGIN NOSUPERUSER NOBYPASSRLS`) con solo los privilegios que la app
necesita (sin `INSERT` directo en `negocio`: la creación de negocios pasa por
la función `SECURITY DEFINER` `crear_negocio(nombre, rubro)`). `turnia_app`
no tiene login ni contraseña: el rol de login real que usa la aplicación se
crea fuera de las migraciones (nunca en el repo ni con contraseña en texto
plano) y se le hace `GRANT turnia_app TO <rol_de_login>`, por ejemplo:

```sql
CREATE ROLE turnia_app_login LOGIN PASSWORD '<secreto, fuera del repo>';
GRANT turnia_app TO turnia_app_login;
```

`DATABASE_URL` en producción debe apuntar a ese rol de login, no al superusuario
de las migraciones.

## Migraciones

```sh
# generar una migración nueva a partir de src/schema.ts
pnpm --filter @turnia/db db:generate

# aplicar las migraciones pendientes contra DATABASE_URL
pnpm --filter @turnia/db db:migrate
```

Las migraciones SQL generadas viven en `packages/db/drizzle/` y se commitean.

**Las migraciones deben aplicarse únicamente a través del migrador de Drizzle**
(`pnpm --filter @turnia/db db:migrate`, que usa `drizzle-orm/node-postgres/migrator`
y la tabla de control `drizzle.__drizzle_migrations`), nunca ejecutando el SQL
crudo directamente contra la base. El SQL de las migraciones personalizadas
(como `0001_rls_multi_tenant.sql`) no es re-ejecutable de forma segura:
`CREATE POLICY`, por ejemplo, no es idempotente (falla si la política ya
existe) y no usa `CREATE OR REPLACE` ni un `DO $$ ... $$` de verificación como sí
hace la creación del rol.

## Tests

Tests de integración (Vitest) contra un Postgres real. Cada corrida crea una base de datos
temporal (`turnia_test_<uuid>`), aplica las migraciones y la elimina al terminar, así los tests
no dependen de orden ni dejan datos.

```sh
docker compose up -d --wait
pnpm --filter @turnia/db test
```

En CI, el job `quality` levanta un servicio `postgres:17-alpine` con healthcheck y
`DATABASE_URL` apuntando a él.
