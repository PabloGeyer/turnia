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

## Migraciones

```sh
# generar una migración nueva a partir de src/schema.ts
pnpm --filter @turnia/db db:generate

# aplicar las migraciones pendientes contra DATABASE_URL
pnpm --filter @turnia/db db:migrate
```

Las migraciones SQL generadas viven en `packages/db/drizzle/` y se commitean.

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
