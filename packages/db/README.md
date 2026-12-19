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

## Negocios (T7)

`src/negocios.ts` expone las operaciones de negocio a nivel usuario (sin negocio
activo), siempre bajo `withUsuario`:

- `crearNegocio(db, usuarioId, { nombre, rubro })`: recorta espacios y valida
  (`nombre` 1–80 caracteres, `rubro` 1–60, sin caracteres de control); si algo
  no cumple lanza `NegocioInvalidoError` con `campo` y no guarda nada. Crea el
  negocio con `crear_negocio()` y devuelve su id; quien lo crea queda `owner`.
- `listarNegocios(db, usuarioId)`: los negocios a los que pertenece el usuario,
  con su `rol`, del más viejo al más nuevo.

La migración `0005_membresia_conserva_owner.sql` garantiza que un negocio nunca
quede sin dueño: borrar o degradar a `staff` al último `owner` falla al hacer
commit (`check_violation`). Traspasar la propiedad dentro de una transacción
(agregar el nuevo dueño y quitar el anterior, en cualquier orden) y borrar el
negocio entero siguen permitidos. El trigger bloquea la fila del negocio
(`FOR UPDATE`) antes de contar dueños, así dos dueños que se degradan en
paralelo no pueden dejarlo en cero: el segundo espera al primero y falla. Consecuencia: un usuario que es el único
dueño de un negocio no puede borrarse (la cascada a `membresia` se rechaza)
hasta borrar o traspasar ese negocio.

## Turnos (Fase 2)

Esquema del motor de turnos (migraciones `0006`–`0008`). Todas las tablas
cuelgan de `negocio_id` con RLS `ENABLE` + `FORCE`, salvo `feriado` (global).
Instantes en `timestamptz` (UTC), franjas en hora local del negocio
(`config_turnos.zona_horaria`), montos en pesos enteros.

| Tabla | Contenido |
|---|---|
| `config_turnos` | 1:1 con `negocio`: zona horaria, anticipación mín. (minutos) y máx. (días), `atiende_feriados`, seña global (`sena_tipo` `ninguna`/`fija`/`porcentaje` + `sena_valor`) y `sena_reembolsable_hasta_horas`. |
| `servicio` | `duracion_min` (> 0, múltiplo de 5), `precio`, `margen_min` (0 por defecto) y seña propia (`heredar`/`ninguna`/`fija`/`porcentaje`). |
| `profesional` | `usuario_id` opcional (login futuro del staff; debe ser miembro del mismo negocio). |
| `profesional_servicio` | Qué servicios hace cada profesional. |
| `franja_horaria` | `dia_semana` 0 (domingo) – 6, `desde` < `hasta` (`time`); `profesional_id` nulo = horario del negocio. |
| `bloqueo` | `inicio` < `fin` (`timestamptz`), opcionalmente de un profesional. |
| `feriado` | Global (`fecha` PK). La migración `0009` carga los feriados nacionales de Argentina 2026 y 2027 (`nacional` para inamovibles y trasladables en su fecha efectiva, `puente` para los días no laborables turísticos). **2027 es provisorio**: cuando se publique el decreto de puentes y traslados, agregar una migración nueva (el `INSERT ... ON CONFLICT` actualiza nombre y tipo). |
| `turno` | `inicio`/`fin` visibles, `ocupado_hasta` = `fin` + margen, `estado` (`reservado`, `cancelado`, `completado`, `ausente`), snapshots de `precio` y `sena_monto`. |

**Sin doble reserva.** `turno_sin_doble_reserva` es una exclusion constraint
(`btree_gist`): dos turnos activos (`reservado`, `completado`, `ausente`) del
mismo `profesional_id` no pueden solapar en `[inicio, ocupado_hasta)`. Los
rangos son semiabiertos (turnos contiguos son válidos) y un turno `cancelado`
libera el horario. Una violación es SQLSTATE `23P01`. Con inserciones
concurrentes exactamente una gana; la otra espera al commit de la primera y
falla con `23P01`, o, si ambas se esperan entre sí, Postgres aborta una como
víctima de deadlock (`40P01`): quien reserve debe tratar ambos códigos como
"horario ocupado" (T5). `franja_horaria_sin_solape` aplica lo mismo a las
franjas del mismo (negocio, profesional o negocio, día).

**`btree_gist`.** `0007_turnos_constraints.sql` hace `CREATE EXTENSION IF NOT
EXISTS btree_gist`. La extensión es *trusted* desde PostgreSQL 13: el rol
que migra debe ser superusuario o dueño de la base con `CREATE` sobre ella, y
el Postgres administrado debe permitir `btree_gist`. La FK
`profesional.usuario_id -> membresia` usa `ON DELETE SET NULL (columna)`
(PostgreSQL 15+; CI y docker compose usan 17).

**Referencias entre negocios.** `servicio` y `profesional` tienen
`UNIQUE (id, negocio_id)` y las tablas hijas (`profesional_servicio`,
`franja_horaria`, `bloqueo`, `turno`) usan FKs compuestas `(…_id, negocio_id)`:
una fila nunca puede apuntar al profesional o servicio de otro negocio, ni
siquiera con el rol dueño de las tablas.

**Permisos de `turnia_app`** (`0008_turnos_rls.sql`):

- Lectura: cualquier miembro (owner o staff) del negocio activo.
- Configuración (`config_turnos`, `servicio`, `profesional`,
  `profesional_servicio`, `franja_horaria`, `bloqueo`): escritura solo para
  owners del negocio activo (`es_owner`); el staff no puede cambiarla.
- `turno`: cualquier miembro puede `INSERT` y `UPDATE` (el staff reserva);
  no hay `DELETE`: cancelar es `UPDATE estado = 'cancelado'`.
- `feriado`: solo `SELECT`; se escribe únicamente desde migraciones/seed.

Tests: `src/turnos.integration.test.ts`.

## Autenticación (Better Auth, T6)

Better Auth (en `apps/web`) necesita leer `usuario` por email y gestionar sus
propias tablas (`session`, `account`, `verification`) sin contexto de tenant
(no hay `app.usuario_id` / `app.negocio_id` seteado durante login, signup,
verificación, etc.), así que no puede usar las políticas de `turnia_app`. La
migración `0003_tricky_senator_kelly.sql` agrega esas tablas y las columnas
que le faltaban a `usuario` (`email_verified`, `image`, `updated_at`); la
migración `0004_auth_roles_rls.sql` crea un rol separado, `turnia_auth`
(`NOLOGIN NOSUPERUSER NOBYPASSRLS`), con:

- `SELECT`/`INSERT`/`UPDATE` en `usuario` (sin `DELETE`: borrar cuentas no es
  parte de T6) a través de políticas RLS permisivas `TO turnia_auth USING
  (true)`, que se suman (OR) a las políticas existentes de `turnia_app` sin
  tocarlas.
- `SELECT`/`INSERT`/`UPDATE`/`DELETE` en `session`, `account` y
  `verification`, con RLS `ENABLE` + `FORCE` y una única política `FOR ALL TO
  turnia_auth USING (true)` en cada una. `turnia_app` no tiene ningún GRANT en
  esas tres tablas (ni falta: sin política pública tampoco podría leerlas vía
  RLS), así que no puede ver sesiones, tokens ni cuentas de ningún usuario.

Como con `turnia_app`, `turnia_auth` no tiene login ni contraseña propios: se
crea un rol de login fuera de las migraciones y se le hace `GRANT turnia_auth
TO <rol_de_login>`:

```sql
CREATE ROLE turnia_auth_login LOGIN PASSWORD '<secreto, fuera del repo>';
GRANT turnia_auth TO turnia_auth_login;
```

El servidor de auth usa su propia variable de entorno, `AUTH_DATABASE_URL`
(ver `apps/web/README.md`), apuntando a ese rol de login; en producción es
obligatoria (igual que `DATABASE_URL` para `turnia_app`). En desarrollo/test
se puede usar la misma URL del superusuario de las migraciones sin crear un
rol de login dedicado, porque ese superusuario ya tiene acceso sin
restricciones.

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
