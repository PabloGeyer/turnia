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
| `turno` | `inicio`/`fin` visibles, `ocupado_hasta` = `fin` + margen, `estado` (`pendiente_sena`, `reservado`, `cancelado`, `completado`, `ausente`), snapshots de `precio` y `sena_monto`. |

**Sin doble reserva.** `turno_sin_doble_reserva` es una exclusion constraint
(`btree_gist`): dos turnos activos (`pendiente_sena`, `reservado`, `completado`, `ausente`; `pendiente_sena` desde la 0012) del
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

## Reservas (Fase 2 · T5)

`src/reservas.ts` (exportado desde `@turnia/db`) reserva, reprograma y cancela
turnos con el motor puro de `@turnia/core`. Cada operación corre en una
transacción `withTenant` (`{ usuarioId, negocioId }`), así que RLS limita todo
al negocio activo: el servicio, profesional o turno de otro negocio se ve como
inexistente. Los instantes (`ahora`, `inicio`) se inyectan; nunca se lee el reloj.

- `consultarDisponibilidad(db, ctx, { servicioId, profesionalId | "cualquiera", desde, hasta, ahora })`:
  carga config, franjas (negocio y profesional), bloqueos (los francos son
  bloqueos de un profesional), feriados, profesionales activos que hacen el
  servicio y turnos ocupados, y devuelve los slots libres (S2). Valida la zona
  horaria (`zona_horaria_invalida` con el nombre de la zona).
- `reservarTurno(db, ctx, { servicioId, profesionalId | "cualquiera", inicio, cliente, ahora })`:
  en UNA transacción recalcula la disponibilidad de ese inicio exacto (solo se
  reservan horarios libres), elige profesional con `elegirProfesional` (S4),
  guarda `fin = inicio + duración`, `ocupado_hasta = fin + margen` (S11) y el
  snapshot de `precio` y `sena_monto` con `calcularSena` (S10).
- `cancelarTurno(db, ctx, { turnoId, ahora })`: `estado = 'cancelado'`,
  `cancelado_at = ahora`; devuelve `{ turno, reembolsable, reembolso }` según
  `sena_reembolsable_hasta_horas` (exactamente N horas antes es reembolsable).
- `reprogramarTurno(db, ctx, { turnoId, nuevoInicio, profesionalId?, ahora })`:
  cancela el original y reserva el nuevo en la misma transacción; si la reserva
  falla no cambia nada. **Regla:** el turno nuevo conserva el `precio` y la
  `sena_monto` del original (no se recalculan con el precio actual), el servicio
  y los datos del cliente; sin `profesionalId` sigue con el mismo profesional.
  No evalúa reembolso: la seña pasa al turno nuevo.

**Feriados y puentes (S9, S13).** Solo los feriados `nacional` cierran (salvo
`atiende_feriados`). `puente` y `no_laborable` NO cierran: el negocio los cierra
con un `bloqueo` explícito.

**Errores de dominio.** Todos son `ReservaError` con `codigo` estable:
`horario_ocupado` (`HorarioOcupadoError`), `horario_no_disponible`,
`servicio_no_disponible`, `profesional_no_disponible` (inexistente, inactivo, de
otro negocio o que no hace el servicio), `cliente_invalido`, `datos_invalidos`,
`zona_horaria_invalida`, `turno_no_encontrado`, `turno_ya_cancelado`,
`turno_no_cancelable`, `turno_pasado`. `23P01` (exclusion constraint) y `40P01`
(deadlock entre inserciones solapadas concurrentes) se traducen a
`HorarioOcupadoError`; nunca se filtra un SQLSTATE crudo. El deadlock (y, con
"cualquiera", perder la carrera por un profesional) se reintenta hasta 5 veces
en una transacción nueva.

**Guards en la base (`0010_turnos_guards.sql`).** Un trigger `BEFORE INSERT OR
UPDATE` en `turno` (SECURITY INVOKER, `search_path` fijado) hace que ni un bug
de la app ni el staff con acceso directo como `turnia_app` puedan saltearse las
reglas. Se eligió INVOKER porque todas las tablas tienen `FORCE ROW LEVEL
SECURITY`: una función definer seguiría sujeta a las políticas y sumaría
superficie de escalamiento; `turnia_app` ya lee `servicio`/`profesional`/
`profesional_servicio` de su negocio. Violaciones: `23514` con `CONSTRAINT`:

- INSERT: `turno_duracion_servicio` (`fin - inicio` = duración del servicio),
  `turno_margen_servicio` (`ocupado_hasta = fin + margen`),
  `turno_servicio_activo`, `turno_profesional_activo`,
  `turno_profesional_servicio` (el profesional hace el servicio).
- UPDATE: `turno_inmutable`: solo `estado` y `cancelado_at` pueden cambiar
  (precio, seña, servicio, profesional, horario, cliente y negocio quedan
  congelados). Reprogramar es cancelar + insertar.
- `CHECK turno_sena_le_precio_check`: `sena_monto <= precio`.

- UPDATE de estado: `turno_estado_transicion`. Solo `reservado → cancelado`
  (con `cancelado_at`, y `cancelado_at` solo se setea al cancelar),
  `reservado → completado` y `reservado → ausente`. `cancelado`, `completado` y
  `ausente` son finales: un turno cancelado no se reactiva.

**Resolución de nombres (pg_temp).** PostgreSQL busca `pg_temp` primero si no
figura en el `search_path`, así que una sesión de `turnia_app` podía crear
`TEMP TABLE profesional/servicio/profesional_servicio` y esquivar el trigger. La
función califica todas las tablas (`public.servicio`, …) y fija
`search_path = pg_catalog, public, pg_temp` (pg_temp al final). Endurecimiento de
despliegue recomendado (no va en la migración porque el nombre de la base no es
fijo y `TEMPORARY` se concede a `PUBLIC` por defecto, así que revocarlo solo a
`turnia_app` no sirve): `REVOKE TEMPORARY ON DATABASE <base> FROM PUBLIC;` y
volver a conceder a los roles que lo necesiten.

**Concurrencia.** `reservarTurno` y `reprogramarTurno` toman, antes de leer la
disponibilidad, un `pg_advisory_xact_lock` por profesional (para "cualquiera",
por cada candidato, en orden de id). Sin él, dos inserciones solapadas se
esperaban en la exclusion constraint y terminaban en deadlock (`40P01`, detectado
tras 1 s); con él la segunda espera y ve el turno ya confirmado. `conReintentos`
queda como red de seguridad acotada. Un `23514` del trigger (p. ej. el servicio
cambió a mitad de la reserva) se traduce a `ReservaError` `reserva_invalida`, sin
el texto de la consulta (que incluiría nombre y teléfono del cliente). Cualquier
otro error de la base durante la escritura se vuelve `ReservaError` `error_base`
con un mensaje genérico, por la misma razón.

**Límites conocidos (no implementados a propósito).**

- Las reglas de horario (franjas, feriados, anticipación mín./máx., grilla) y
  de bloqueos viven solo en el código de la app: la base solo garantiza
  duración, margen, profesional/servicio válidos, snapshots y no solapamiento.
  Un INSERT directo de `turnia_app` en un horario cerrado no se rechaza.
- `ahora` lo aporta quien llama: el bot/panel debe pasar el reloj real. La base
  no valida que `ahora` sea cierto (p. ej. cancelaciones "retroactivas").
- Por lo anterior, el SQL directo no es un punto de entrada: solo las funciones
  de `src/reservas.ts`.

Como el trigger corre antes que el `WITH CHECK` de RLS, un INSERT de turno hacia
otro negocio falla con `23514` (no `42501`); sigue rechazado. `precio` y
`sena_monto` no se comparan con el servicio al insertar (son snapshots).

Tests: `src/reservas.integration.test.ts`.

## Pagos (Fase 4 · T2)

Señas con Mercado Pago (migraciones `0012_pagos.sql` y `0013_pagos_link_webhooks.sql`, `src/pagos.ts`, exportado desde `@turnia/db`). Sin
credenciales reales todavía: la base y estas operaciones no hablan con Mercado Pago; quien las llama (worker,
web) ya verificó el pago contra la API de MP con el token del negocio.

**Esquema.**

| Cambio | Detalle |
|---|---|
| `turno.estado = 'pendiente_sena'` + `turno.vence_at` | Turno reservado a la espera de la seña. `vence_at` es obligatorio si y solo si el estado es `pendiente_sena` (CHECK `turno_vence_at_check`; se limpia al salir del estado) y la seña de un pendiente es > 0. |
| `turno_sin_doble_reserva` | Recreada: `pendiente_sena` **ocupa** el horario igual que `reservado`/`completado`/`ausente`. Vencer o cancelar lo libera. |
| `config_turnos.sena_plazo_pago_minutos` | Plazo de pago, 30 por defecto, CHECK 5..1440 (S6). Todavía no lo expone `ConfigNegocio` de `@turnia/core` (el asistente no lo configura). |
| `mp_cuenta` | 1:1 con `negocio`: `mp_user_id`, `access_token_cifrado`, `refresh_token_cifrado`, `expira_at`, `conectado_at`, `scope`. |
| `pago` | `negocio_id`, `turno_id` (FK compuesta al mismo negocio; **un solo pago vigente por turno**: índice único parcial `pago_turno_vigente_unique` sobre `turno_id` `WHERE estado IN ('pendiente','aprobado')`), `proveedor` (`mercadopago`), `preferencia_id`, `mp_payment_id` (`UNIQUE(proveedor, mp_payment_id)`), `monto` (entero, = `turno.sena_monto`), `estado`, `aprobado_at`, `reembolso_motivo`/`reembolso_solicitado_at`/`reembolso_id`/`reembolsado_at`, `reembolso_intentos` (entero, 0 por defecto), `ultimo_error` (código corto, ≤ 100). |
| `webhook_evento` | `proveedor`, `evento_id`, `recibido_at`, `procesado_at`, `resultado`; `UNIQUE(proveedor, evento_id)` para idempotencia. Global (sin negocio). Para reprocesar sin que MP reenvíe: `payment_id`, `mp_user_id`; y el estado **fallido** (reintentos agotados, no final): `fallido_at`, `reproceso_intentos`, `reproceso_proximo_at`, `abandonado_at` (CHECK: no puede estar `procesado_at` y `fallido_at` a la vez). |

**Por qué no `ALTER TYPE ... ADD VALUE`.** El migrador de Drizzle corre todas las migraciones pendientes en una
sola transacción y Postgres no deja usar un valor de enum recién agregado en esa misma transacción (55P04); la
exclusion constraint lo necesita. La migración recrea `turno_estado` (rename + create + `ALTER COLUMN ... TYPE`).
Consecuencia: el rol que migra debe ser **dueño de los tipos y funciones** además de las tablas (reemplaza
`turno_validar()` y recrea el enum). Los tests que migran por etapas ocultan la 0011 **y las posteriores**.

**Migración 0013 (T6) y la regla de inmutabilidad.** La 0012 ya estaba mergeada a main (PR #18): una base que la
aplicó no vuelve a correrla. Por eso todo lo posterior (`pago.link_pago`/`link_error`/`reembolso_rechazos`, las
columnas y el estado *fallido* de `webhook_evento`, el guard `pago_insert_sin_link` y el resto de `pago_validar()`,
`mp_conexion_estado()`, los grants por columna de `turnia_app`/`turnia_worker` y las políticas de lectura de
nombres de `negocio`/`servicio` para el worker) vive en `0013_pagos_link_webhooks.sql`, que parte del esquema de la
0012 de main. Las columnas nuevas son `NULL` o `DEFAULT 0`: las filas existentes se conservan.
`src/pagos.migracion0013.integration.test.ts` migra 0000→0012, siembra pagos/turnos/eventos, aplica la 0013 y compara
el catálogo (columnas, constraints, índices, políticas, grants, funciones con su `proconfig`, triggers) con una base
nueva 0000→0013: deben ser idénticos.

**Regla: una migración mergeada a main nunca se edita; se agrega una nueva** (`pnpm --filter @turnia/db db:generate`
y, para SQL a mano, `drizzle-kit generate --custom`).

**Tokens (S3).** Se guardan como texto cifrado opaco (AES-256-GCM con `PAGOS_TOKENS_KEY`, en el código de la
app): la base nunca ve el token en claro y no valida el formato del cifrado, solo que no esté vacío.
`mp_cuenta` solo la ven y escriben los **owners** del negocio activo (`es_owner`); el staff no tiene ninguna
política, ni de lectura (ve 0 filas) ni de escritura (`42501`). Otro negocio no ve nada. Para que el staff vea
"conectado / no conectado" existe `mp_conexion_estado()` (abajo).

**Cuenta de MP como repositorio (`src/mp-cuenta.ts`).** `apps/web` no toca `mp_cuenta` ni `schema`: llama a
`conectarCuenta(db, ctx, cuenta)` (alta o reemplazo; solo owners, el staff recibe `42501`), `leerCuenta` (sin tokens, ni
cifrados: `{ mpUserId, conectadoAt, expiraAt }`; el staff recibe `null`), `desconectarCuenta` (borra la fila; `false` si no había) y
`listarUltimosPagos` (los 20 últimos pagos del negocio activo con `linkPago`/`linkError`; cualquier miembro). Mismas RLS y grants que
antes: todo corre como `turnia_app` bajo `withTenant`.

**`mp_conexion_estado()` / `estadoConexionMp(db, ctx)`.** Función `SECURITY DEFINER` (plpgsql, `row_security = off` como
`es_miembro`) que devuelve **una fila con solo `{ conectado, conectado_at }`** del negocio activo si quien llama es miembro; sin
contexto de tenant o sin ser miembro devuelve `conectado = false` (no revela nada). `search_path` fijado a
`pg_catalog, public, pg_temp` (`pg_temp` al final), todo calificado con `public.`, `REVOKE ALL ... FROM PUBLIC` y `EXECUTE` solo para
`turnia_app` (el worker no la ejecuta: `42501`). Nunca devuelve tokens, ni cifrados, ni el id de la cuenta. Es lo que usa el panel para el
staff. Es plpgsql y no `LANGUAGE sql` a propósito: el cuerpo no se planifica al crear la función, así un migrador dueño sin `BYPASSRLS`
puede correr la migración aunque `mp_cuenta` tenga `FORCE ROW LEVEL SECURITY`.

**Rol `turnia_worker`** (mismo modelo que `turnia_auth`, 0004): `NOLOGIN NOSUPERUSER NOBYPASSRLS`; el login real
se crea fuera de las migraciones con `GRANT turnia_worker TO <login>` y se usa en `apps/worker`. Trabaja sin tenant
(un webhook o el vencimiento cruzan negocios), así que sus políticas son `TO turnia_worker USING (true)` y lo que lo
limita son los GRANTs por columna:

| Tabla | `turnia_worker` | `turnia_app` |
|---|---|---|
| `webhook_evento` | `SELECT`, `INSERT`, `UPDATE (procesado_at, resultado, fallido_at, reproceso_intentos, reproceso_proximo_at, abandonado_at)`; sin `DELETE` | **nada** (`42501`, ni con tenant) |
| `mp_cuenta` | `SELECT (negocio_id, mp_user_id, access_token_cifrado, refresh_token_cifrado, expira_at)` y `UPDATE (access_token_cifrado, refresh_token_cifrado, expira_at)` (renovar tokens); no lee `scope` ni `conectado_at` | solo owners (`SELECT/INSERT/UPDATE/DELETE`) |
| `pago` | `SELECT`; `UPDATE` de estado, `mp_payment_id`, `aprobado_at`, `reembolso_*`, `reembolso_intentos`, `reembolso_rechazos`, `ultimo_error`, `preferencia_id`, `link_pago`, `link_error`; `INSERT (negocio_id, turno_id, monto, estado, mp_payment_id, aprobado_at, reembolso_motivo, reembolso_solicitado_at, actualizado_at)` **solo** de pagos que nacen `reembolso_pendiente` con motivo `pago_duplicado`/`monto_distinto` (política `pago_worker_insert` + trigger); nunca `monto` (`42501`) | miembros: `SELECT`; `INSERT (negocio_id, turno_id, monto)` **únicamente** (el pago nace `pendiente`: nombrar `estado`, `preferencia_id`, `link_pago`, `link_error`, `mp_payment_id` o `reembolso_*` es `42501`; el trigger además rechaza —`pago_insert_sin_link`, `23514`— cualquier INSERT con preferencia, link o error); `UPDATE (estado, turno_id, reembolso_motivo, reembolso_solicitado_at, actualizado_at)`, sin `preferencia_id` ni `DELETE` |
| `turno` | `SELECT (id, negocio_id, profesional_id, servicio_id, inicio, fin, estado, sena_monto, vence_at, cancelado_at)` y `UPDATE (estado, cancelado_at, vence_at)`. **Sin** `cliente_nombre`, `cliente_telefono`, `precio`, `ocupado_hasta` ni `created_at`: `SELECT *` o leer el teléfono falla con `42501` | igual que antes (0008) |

Además `EXECUTE` en `app_setting_uuid`, `es_miembro` y `es_owner` (las políticas PUBLIC de `turno` las evalúan
también para el worker; sin contexto devuelven `false`). El worker no lee `servicio`, `config_turnos` ni nada más. Las consultas del worker deben nombrar las columnas del turno (`TurnoPago` es lo que `confirmarPago` devuelve); si un job de WhatsApp necesita el nombre o teléfono del cliente, se agrega ese grant puntual cuando exista ese job.

**`turnia_app` no puede aprobar un pago.** Las escrituras de `pago` desde un login de la app pasan por: column
grants (no puede tocar `mp_payment_id`, `aprobado_at`, `monto`, `reembolso_id`…), política (`INSERT` solo
`pendiente`; `UPDATE` solo sobre `pendiente`/`aprobado`) y el trigger `pago_validar` (INVOKER, `search_path`
fijado, tablas con `public.`, mismo criterio que 0010):

- INSERT: `estado = 'pendiente'`, el turno del mismo negocio está `pendiente_sena` y `monto = sena_monto`
  (`pago_estado_inicial`, `pago_turno_pendiente`, `pago_monto_turno`).
- UPDATE: `monto`, `proveedor`, `negocio_id` inmutables; `preferencia_id` se fija una vez mientras el pago está
  `pendiente`; `mp_payment_id` se fija una vez y solo al pasar a `aprobado` (nadie puede "ocupar" ids ajenos);
  `turno_id` solo se mueve para un pago aprobado hacia un turno `reservado` con la misma seña (reprogramar)
  (`pago_inmutable`).
- INSERT también de un pago ya `reembolso_pendiente` con motivo `pago_duplicado` o `monto_distinto` (un pago de MP que
  no pudo ser la seña del turno); solo lo admite la política de `turnia_worker`, `turnia_app` sigue limitado a `pendiente`.
- Estados (`pago_estado_transicion`): `pendiente → aprobado | rechazado`; `rechazado → aprobado` (pago tardío: el
  horario ya se liberó); `aprobado → reembolso_pendiente`; `reembolso_pendiente → reembolsado | reembolso_fallido`;
  `reembolso_fallido → reembolso_pendiente` (reintento, solo mientras `reembolso_intentos < 5`) `| reembolsado`.
  `reembolsado` es final. Esta es exactamente `TRANSICIONES_PAGO` de `@turnia/core`: un test enumera todos los pares
  de estados contra el trigger y los compara con la tabla de core, así que no pueden divergir.
- `reembolso_intentos` (`pago_reembolso_intentos`): nunca baja y sube de a 1; con 5 intentos fallidos el pago queda
  `reembolso_fallido` y la base rechaza `fallido → pendiente`.
- `reembolso_rechazos` (`pago_reembolso_rechazos`, CHECK `<= reembolso_intentos`): cuántos de esos intentos MP los **rechazó definitivamente**
  (un error de red, rate limit o timeout no cuenta); nunca baja y sube de a 1. El worker rota la clave de idempotencia del
  reembolso solo cuando sube (ver `apps/worker`).
- CHECKs de consistencia: `aprobado`/`reembolso_*` ⇔ `mp_payment_id` y `aprobado_at`; `reembolso_*` ⇔ motivo
  (`cancelado_cliente`, `cancelado_negocio`, `pago_tardio`, `pago_duplicado`, `monto_distinto`) y `reembolso_solicitado_at`; `reembolsado` ⇔
  `reembolso_id` y `reembolsado_at`.

**Máquina de estados de `turno`** (trigger `turno_validar`, 0012): INSERT `pendiente_sena` (con `vence_at`);
`pendiente_sena → reservado` **solo si existe un pago `aprobado` del turno** (que el plazo no haya vencido lo
decide `confirmarPago` con `ahora`, la base no tiene reloj); `pendiente_sena → cancelado` con `cancelado_at`;
cualquier otra salida de `pendiente_sena` y `reservado → pendiente_sena` se rechazan (`turno_estado_transicion`,
23514). `vence_at` no se puede extender (`turno_inmutable`). Todos los guards de 0010 siguen.

**Operaciones** (errores `PagoError` con `codigo` estable: `datos_invalidos`, `pago_no_encontrado`,
`pago_no_pendiente`, `mp_payment_id_en_uso`, `preferencia_ya_registrada`, `transicion_invalida`, `error_base`;
`traducirErrorPago` nunca filtra SQL, parámetros ni ids, igual que `traducirErrorReserva`):

*Como `turnia_app`, bajo `withTenant`:*

- `reservarConSena(db, ctx, input)` → `{ turno, pago }`. Reusa `reservarEnTx` (misma disponibilidad, advisory locks
  por profesional, reintentos y errores que `reservarTurno`). Con seña > 0 inserta `pendiente_sena` con
  `vence_at = min(ahora + sena_plazo_pago_minutos, inicio)` (nunca más allá del inicio) y crea el `pago`
  `pendiente` por el snapshot de `sena_monto`, en la misma transacción. Con seña 0 es idéntico a `reservarTurno`
  (`reservado`, sin `vence_at`, `pago: null`).
- `registrarPreferencia` **se eliminó**: `turnia_app` ya no puede escribir `preferencia_id` (ni insertar un pago con
  preferencia o link); las preferencias y el link los guarda solo el worker con `registrarLinkDePago` (ver "Link de pago de la seña").
- `cancelarTurno(db, ctx, { turnoId, ahora, quienCancela? })` — **cambio compatible**: `quienCancela` es
  `"cliente"` (default, comportamiento anterior) o `"negocio"`. Negocio: siempre reembolsable (S8,
  `reembolsable: true`, `reembolso = sena_monto`). Cliente: según `sena_reembolsable_hasta_horas`. Con un pago
  `aprobado` y seña reembolsable, el pago pasa a `reembolso_pendiente` (`cancelado_negocio`/`cancelado_cliente`) en
  la misma transacción; fuera de ventana (cliente) queda `aprobado` (el negocio se queda la seña). También cancela
  un `pendiente_sena` (libera el horario y pasa su pago a `rechazado`). El resultado suma `pago`.
  `reprogramarTurno` sigue sin aceptar `pendiente_sena` (`turno_no_cancelable`) y, para un turno pagado, **traslada
  el pago aprobado al turno nuevo** (la seña pasa con el turno).

*Como `turnia_worker`, sin tenant* (`db` conectado con el login del worker):

- `confirmarPago(db, { negocioId, turnoId | preferenciaId, mpPaymentId, monto, ahora })`, idempotente por
  `mp_payment_id`, bajo lock del turno: mismo `mpPaymentId` → `ya_procesado` (sin escrituras); otro pago distinto
  sobre un turno que ya tiene el suyo → `pago_distinto`: se **guarda como su propia fila** `pago` ya en
  `reembolso_pendiente` con motivo `pago_duplicado` (monto = lo cobrado; el pago original y el turno no se tocan);
  monto ≠ seña → `monto_invalido`: igual, fila propia `reembolso_pendiente` con motivo `monto_distinto`, y el turno
  sigue `pendiente_sena` con su pago `pendiente` esperando la seña correcta (o vence). En ambos casos `pago` es la
  fila nueva y `turno` es `TurnoPago` (sin datos personales). Turno
  `pendiente_sena` y `ahora < vence_at` → pago `aprobado` + turno `reservado` (`confirmado`); si no (vencido —
  `ahora >= vence_at` —, cancelado por el negocio o ya barrido) → pago `aprobado` y enseguida `reembolso_pendiente`
  (`pago_tardio`) y, si el turno seguía `pendiente_sena`, se cancela acá (`tardio`): el estado final no depende de
  si `vencerPendientes` corrió antes. Un `mp_payment_id` ya usado por otro pago → `mp_payment_id_en_uso`.
- `vencerPendientes(db, { ahora, limite })` → `{ vencidos, hayMas }`: cancela los `pendiente_sena` con
  `vence_at <= ahora` y pasa sus pagos `pendiente` a `rechazado` (en la lista de estados no hay `expirado`), hasta
  `limite` (1–1000) por transacción, los más viejos primero, con `FOR UPDATE SKIP LOCKED`: corridas concurrentes
  no se pisan y lo que otro tiene bloqueado se recoge en la pasada siguiente. Repetir mientras `hayMas`.
- `listarReembolsosPendientes(db, { limite })` y `registrarReembolso(db, { pagoId, resultado, ahora })`:
  `reembolso_pendiente → reembolsado` (con `reembolsoId`) o `reembolso_fallido` (con `error`, sanitizado a
  `[A-Za-z0-9_.: -]` y 100 caracteres); también `reembolso_fallido → reembolsado`. Cada resultado registrado desde
  `reembolso_pendiente` es un intento (`reembolso_intentos + 1`). Devuelve `{ pago, cambio, agotado }`. Idempotente:
  reportar el estado que el pago ya tiene devuelve `cambio: false` (sin intento extra); cualquier otro salto es
  `transicion_invalida`.
- `reintentarReembolsosFallidos(db, { ahora, limite })` → `{ reintentados, agotados }`: pasa a `reembolso_pendiente`
  los `reembolso_fallido` con menos de 5 intentos (para que el worker vuelva a pedir el reembolso a MP; llamarlo
  periódicamente). Los que ya gastaron los 5 intentos quedan `reembolso_fallido`, vuelven en `agotados` para
  informarlos (alerta / panel) y **no se reintentan más solos**.
- `registrarWebhookEvento` / `cerrarWebhookEvento`: `UNIQUE(proveedor, evento_id)`. Guarda `paymentId` y `userId` de la
  entrega (para reprocesarla sin MP). La entrega repetida devuelve `nuevo: false`; si `procesado` es `false` el primer intento
  no terminó y hay que reprocesar (`confirmarPago` es idempotente). Devuelve además `intento`: 0 en la primera pasada; si el
  evento estaba `fallido`, la reentrega **empieza la pasada siguiente** (`intento` 1, 2…, para que su job no se colapse con el
  fallido) y empuja el backoff de la reconciliación. `cerrarWebhookEvento` limpia el estado fallido.
- **Un evento con los reintentos agotados NO es final** (el cliente pudo pagar): `marcarWebhookFallido` lo deja `fallido`
  (`resultado` = código, `procesado_at` nulo) con la próxima pasada a `esperaReprocesoMs` (5 min, duplicando, tope 6 h).
  `reclamarWebhooksFallidos(db, { ahora, limite })` → `{ reprocesar, abandonados }` es una pasada de reconciliación:
  devuelve los vencidos (recibidos hace menos de 72 h, con `payment_id`) y los **reprograma ya** (es un lease: si quien llama
  muere antes de encolar, se reintenta en la próxima fecha); los de más de 72 h salen **una sola vez** en `abandonados`
  (la alerta) y no vuelven a reprocesarse por esta vía (una reentrega de MP todavía puede). Pasadas simultáneas no
  reciben el mismo evento (`SKIP LOCKED`).

**Concurrencia.** Todo camino que escribe `pago` bloquea primero la fila del `turno` (`FOR UPDATE`) y después la del
pago: un solo orden de locks, sin deadlocks entre `confirmarPago`, `vencerPendientes`, `cancelarTurno`,
`registrarReembolso` y `registrarLinkDePago`. Las reservas siguen serializadas por el advisory lock por
profesional. Los tests corren 10 veces confirmar ∥ vencer y confirmar ∥ cancelar sobre el mismo turno.

**Constantes duplicadas a unificar** con `@turnia/core`: los motivos de reembolso (`cancelado_cliente`,
`cancelado_negocio`, `pago_tardio`, `pago_duplicado`, `monto_distinto`) y el plazo por defecto (30 min,
`PLAZO_PAGO_POR_DEFECTO_MIN` en `reservas.ts`). Las transiciones de pago ya no están duplicadas sin control: las
fija `TRANSICIONES_PAGO` de core y un test las compara con el trigger; el límite de 5 reintentos vive en
`REEMBOLSO_INTENTOS_MAXIMO` (core) y en el trigger.

**Límites conocidos.** `ahora` lo aporta quien llama (la base no tiene reloj: `vence_at` se compara en el código).
El formato del texto cifrado de los tokens no se valida.

**Riesgos aceptados (documentados).**

- *Worker comprometido.* Quien controle el login `turnia_worker` puede reescribir los tokens de `mp_cuenta` (solo ve
  texto cifrado: sin `PAGOS_TOKENS_KEY` no los descifra, pero puede pisarlos con otros valores) y **aprobar pagos** (`mp_payment_id` y `aprobado_at` están en su grant: confirmar
  una seña sin que MP la haya cobrado). Es inherente a un rol que confirma pagos sin tenant; se mitiga con
  mínimo privilegio (sin datos personales de clientes, sin `monto`, sin `DELETE`, sin crear turnos), un login
  propio con la contraseña solo en `apps/worker`, y que la clave de cifrado no viva en la base. Aceptado.
- *Mover un pago aprobado a otro turno.* `pago_validar` permite cambiar `turno_id` de un pago aprobado hacia un turno
  `reservado` del mismo negocio con la misma seña (así `reprogramarTurno` traslada la seña). Un miembro del staff
  podría provocarlo con SQL propio vía `turnia_app` (tiene `UPDATE (turno_id)`): es abuso de negocio dentro de su
  propio negocio, no escalada de privilegios (no cruza negocios ni crea dinero). Queda como límite conocido para
  endurecer más adelante (p. ej. mover el traslado a una función `SECURITY DEFINER` que solo llame
  `reprogramarTurno`).

Tests: `src/pagos.integration.test.ts`.

### Link de pago de la seña (Fase 4 · T6)

`pago.link_pago` (URL https de Mercado Pago, ≤ 2048, sin credenciales ni espacios: CHECK `pago_link_check`) y
`pago.link_error` (código corto ≤ 100: `mp_no_conectado`, `mp_red`…). El link exige `preferencia_id` y excluye a
`link_error` (`pago_link_consistente_check`). **Solo lo escribe el worker** (es quien lee los tokens de `mp_cuenta`):
`turnia_app` no tiene `GRANT` sobre esas columnas (`42501`: que el staff no pueda poner un link ajeno que el cliente
terminaría pagando) y `turnia_worker` recibe `UPDATE (preferencia_id, link_pago, link_error)`. El trigger `pago_validar`
fija el link una vez y solo mientras el pago está `pendiente`. Para armar el título de la preferencia el worker lee
`negocio(id, nombre)` y `servicio(id, nombre)` (grant por columna + política `TO turnia_worker`).

| Función | Rol | Qué hace |
|---|---|---|
| `leerPagoParaLink(db, pagoId)` | worker | Monto, estado, plazo del turno (`venceAt`), preferencia/link y nombres de negocio y servicio; sin datos del cliente. |
| `registrarLinkDePago(db, { pagoId, preferenciaId, link, ahora })` | worker | Guarda preferencia + link de un pago `pendiente` (bajo el lock del turno). Repetir lo mismo no cambia nada; otra preferencia → `preferencia_ya_registrada`; pago ya no pendiente → `pago_no_pendiente`; link inválido → `datos_invalidos`. Limpia `link_error`. |
| `marcarLinkNoDisponible(db, { pagoId, codigo, ahora })` | worker | Deja el código (sanitizado) en un pago pendiente sin link; el turno sigue su vencimiento normal. |
| `obtenerLinkSena(db, ctx, turnoId)` | app | `{ estado, link, linkError }` del pago vigente del turno para cualquier miembro del negocio activo; `null` si no hay pago (o es de otro negocio). |

`listarPagosSinLink(db, { ahora, limite, minAntiguedadMs })` (worker) devuelve los pagos `pendiente` sin link ni error cuyo turno sigue
`pendiente_sena` con plazo por delante y que tienen más de `minAntiguedadMs`: son los que perdieron su job (Redis caído al reservar); el
worker los vuelve a encolar. **El único camino que guarda `preferencia_id` y `link_pago` es `registrarLinkDePago`** (worker): `turnia_app`
no puede escribirlos ni con UPDATE ni con INSERT (grants por columna + trigger), así que ningún miembro puede plantar un link ajeno.
Los `INSERT` de `reservarConSena` usan SQL con columnas explícitas (un `insert` de drizzle nombra todas las columnas y chocaría con el grant).

## Clientes y conversaciones (Fase 5 · T2)

Clientes por negocio, conversaciones de WhatsApp, mensajes y la cuenta de WhatsApp del negocio (migración
`0014_clientes_conversaciones.sql`; repositorio en `src/clientes.ts`, `src/conversaciones.ts` y `src/wa-cuenta.ts`, exportado desde
`@turnia/db`). Sin Meta todavía: la base y estas funciones no hablan con WhatsApp; quien las llama (worker, web) ya verificó la firma
del webhook y descifra/cifra el token. Todas las tablas tienen RLS `ENABLE` + `FORCE`. Como la 0014 es nueva, no se editó ninguna
migración anterior: `turno_validar()` se reemplazó con `CREATE OR REPLACE` y las columnas nuevas son `NULL`.

**Esquema.**

| Tabla | Contenido |
|---|---|
| `cliente` | `negocio_id`, `telefono` (E.164, `UNIQUE (negocio_id, telefono)`; `NULL` solo si está borrado), `nombre?` (1–100), `creado_at`, `ultimo_contacto_at`, `borrado_at`. CHECK `cliente_borrado_check`: `borrado_at` ⇔ `telefono` nulo, y un borrado no tiene nombre. `UNIQUE (id, negocio_id)` es el blanco de las FK compuestas. |
| `turno.cliente_id` | Nullable (turnos anteriores y cargas a mano sin cliente), FK compuesta `(cliente_id, negocio_id)`: nunca apunta al cliente de otro negocio. **Inmutable** (`turno_inmutable`) y no se puede reservar a nombre de un cliente borrado (`turno_cliente_borrado`). La migración **no** vincula los turnos viejos (los teléfonos de `turno` son texto libre sin normalizar): quedan en `NULL`. |
| `conversacion` | 1:1 por `(negocio_id, cliente_id)`. `estado` `bot`/`humano`, `derivada_at`, `derivada_motivo` (código `[a-z0-9_]{1,100}`: nunca texto del cliente), `tomada_por` (FK compuesta a `membresia`, `ON DELETE SET NULL (tomada_por)`), `ultimo_mensaje_cliente_at` (abre la ventana de 24 h). CHECK: en `bot` no hay derivación ni dueño; en `humano` hay `derivada_at` y motivo. |
| `mensaje` | `conversacion_id` + `negocio_id` (FK compuesta), `orden` (identity, orden total), `direccion` `entrante`/`saliente`, `autor` `cliente`/`bot`/`persona`, `tipo` `texto`/`audio`/`imagen`/`otro` (solo entrantes) o `plantilla`/`link_sena` (solo salientes), `contenido` (1–4096, `NULL` si es un audio sin transcribir o si se borró al cliente), `usuario_id` (solo `persona`; FK a `membresia`, `SET NULL`), `wa_message_id` (1–256; **obligatorio en entrantes**, `UNIQUE (negocio_id, wa_message_id)` = idempotencia), `estado_envio` (solo salientes: `pendiente` → `enviado`/`entregado`/`leido`/`fallido`/`cancelado`), `creado_at`. Se usan `text` + CHECK y no enums: agregar un valor a un enum dentro del migrador de Drizzle choca con 55P04 (ver Pagos). |
| `wa_cuenta` | 1:1 con `negocio`: `phone_number_id` (**único global**: un número pertenece a un solo negocio), `waba_id`, `display_phone`, `access_token_cifrado`, `conectado_at`. |

**Permisos** (grants por columna; todo `INSERT` del código usa SQL con columnas explícitas porque un `insert` de Drizzle nombra todas):

| Tabla | `turnia_app` (miembros del negocio activo) | `turnia_worker` (sin tenant) |
|---|---|---|
| `cliente` | `SELECT`; `INSERT (negocio_id, telefono, nombre, creado_at, ultimo_contacto_at)`; `UPDATE (nombre, telefono, borrado_at)` con política: el `WITH CHECK` exige `es_owner` si `borrado_at` deja de ser `NULL` (**solo el owner borra**; el staff recibe `42501`). Sin `DELETE`. El trigger `cliente_validar` deja `telefono` solo en `NULL` y vuelve final al borrado. | `SELECT`; `INSERT` (mismas columnas); `UPDATE (nombre, ultimo_contacto_at)`. No cambia el teléfono ni borra, no toca borrados. |
| `conversacion` | `SELECT`; `UPDATE (estado, derivada_at, derivada_motivo, tomada_por)` (`tomada_por` solo uno mismo). No crea ni borra. | `SELECT`; `INSERT (negocio_id, cliente_id, creado_at, ultimo_mensaje_cliente_at)`; `UPDATE (estado, derivada_at, derivada_motivo, ultimo_mensaje_cliente_at)`. **No puede pasar `humano → bot`** (`conversacion_devolver_solo_persona`: el trigger exige que quien devuelve sea miembro de `turnia_app`) ni asignar `tomada_por`. |
| `mensaje` | `SELECT`; `INSERT` **solo** `saliente` + `autor = 'persona'` + `usuario_id` = quien llama + `pendiente`, con la conversación en `humano` (política + trigger); `UPDATE (contenido, wa_message_id)` solo owners y solo para borrar a un cliente. Sin `DELETE`. | `SELECT`; `INSERT` solo autor `cliente` o `bot` (nunca `persona`); `UPDATE (contenido, wa_message_id, estado_envio)` acotado por el trigger `mensaje_validar`: `contenido` solo pasa de `NULL` a texto (transcribir un audio) y `wa_message_id` se fija una vez. |
| `wa_cuenta` | Solo **owners** (`SELECT/INSERT/UPDATE/DELETE`); el staff ve 0 filas y recibe `42501` al escribir. | `SELECT (negocio_id, phone_number_id, waba_id, access_token_cifrado)`; sin `display_phone` ni `conectado_at`, sin escribir. |
| `turno` | igual que antes | + `SELECT (cliente_id)` (un uuid: saber qué turnos tiene un cliente); sigue sin `cliente_nombre` ni `cliente_telefono`. |

`wa_conexion_estado()` / `estadoConexionWa(db, ctx)`: `SECURITY DEFINER` (plpgsql, `row_security = off`, `search_path = pg_catalog, public, pg_temp`,
`REVOKE ALL ... FROM PUBLIC`, `EXECUTE` solo `turnia_app`) que devuelve `{ conectado, conectado_at, display_phone }` a cualquier miembro, sin el token ni los ids.
Es lo que ve el staff. El worker no la ejecuta.

**Tokens de WhatsApp (S4).** Se guardan cifrados (AES-256-GCM en la app): la base no ve el texto plano ni valida el formato (solo `1..4096` caracteres).
Decisión de clave: recomendamos una clave **propia** (`WHATSAPP_TOKENS_KEY`) y no reusar `PAGOS_TOKENS_KEY`, atando el cifrado al `negocio_id` (AAD): con
claves separadas, filtrar una no expone la otra integración. Es solo código de la app (T3/T5/T6); la base no depende de ello. Un `phone_number_id`
ya conectado a otro negocio devuelve `numero_en_uso` (el owner descubre que ese id está tomado, y nada más).

**Borrar un cliente (S9, Ley 25.326): `borrarCliente(db, ctx, { clienteId, ahora })`.** Solo un **owner** del negocio (el borrado es irreversible y es una decisión
legal del responsable del tratamiento; el staff lee y edita nombres pero recibe `solo_owner`). Anonimiza, no borra la fila, en una transacción:

| Se BORRA | Se CONSERVA (y por qué) |
|---|---|
| `cliente.telefono` y `cliente.nombre` → `NULL` (+ `borrado_at`) | La fila de `cliente`: los turnos la referencian; sin datos personales. |
| `turno.cliente_nombre` → `'Cliente eliminado'` y `turno.cliente_telefono` → `'eliminado'` en **todos** sus turnos (marcas fijas, irreversibles) | Los turnos: horario, servicio, profesional, precio, seña y estado (agenda y contabilidad). Los futuros **no se cancelan**: se informan en `turnosFuturosActivos`. |
| `mensaje.contenido` → `NULL` en toda su conversación (cualquier autor) y `mensaje.wa_message_id` → `sha256:<hex>` (el `wamid` de Meta codifica el número) | Las filas de `mensaje` (dirección, autor, tipo, instante, estado de envío) y la de `conversacion` (se oculta de la bandeja). El hash conserva la idempotencia: una reentrega tardía del mismo mensaje de Meta se reconoce como duplicado y no resucita al cliente. |
| | Los `pago` **intactos**: solo guardan importes, estados e ids de Mercado Pago, sin datos personales, y los necesita la contabilidad y los reembolsos. Siguen apuntando a su turno. |

Es idempotente (`yaBorrado: true`). El mismo número que vuelva a escribir entra como un cliente **nuevo** (otra fila, sin historial). Los guards: el trigger `turno_validar`
solo deja cambiar `cliente_nombre`/`cliente_telefono` a las marcas fijas **y** si el cliente ya está borrado (primero se marca el cliente, después los turnos), y
`mensaje_validar` solo deja vaciar `contenido` en ese caso. **Lo que la base no cubre**: copias fuera de ella (audios descargados, logs, transcripciones en el proveedor de IA)
y el `derivada_motivo` (un código, nunca texto del cliente). Quien integre T5 debe borrar esas copias.

**Mensajes entrantes (`registrarMensajeEntrante`, worker).** En una transacción: (1) reentrega → si ya existe un mensaje con ese `wa_message_id` (o su hash), devuelve
`duplicado: true`, `debeResponderBot: false` sin escribir; (2) `INSERT ... ON CONFLICT (negocio_id, telefono) DO UPDATE` del cliente y
`INSERT ... ON CONFLICT (negocio_id, cliente_id) DO UPDATE` de la conversación (dos mensajes simultáneos de un número nuevo dejan **un** cliente y **una** conversación;
la ventana usa `greatest`: nunca retrocede); (3) `INSERT ... ON CONFLICT (negocio_id, wa_message_id) DO NOTHING` del mensaje (si una entrega simultánea ganó, esta es la
duplicada). `debeResponderBot` es `false` si la conversación está en `humano`: el mensaje se guarda igual.
Un duplicado que pierde la carrera (pasó el paso 1 mientras la entrega original aún no había hecho commit) **deshace toda su transacción** —incluidos los upserts del cliente y
la conversación—: una reentrega con un `ahora` posterior no mueve `ultimo_contacto_at` ni `ultimo_mensaje_cliente_at`. Test determinista con el original sin commit.

**Carrera derivar/tomar ↔ respuesta del bot.** Quien cambia el estado (`derivarConversacion`, `tomarConversacion`, `devolverAlBot`) toma la fila de la conversación
`FOR UPDATE`; quien escribe como bot o persona la toma `FOR SHARE` y verifica el estado bajo ese lock (`registrarMensajeSaliente`, `responderComoPersona`, **y** el trigger
`mensaje_validar`, así que vale también para SQL directo: `mensaje_bot_pausado`, `mensaje_persona_requiere_humano`). Resultado: o la respuesta quedó registrada **antes** (el
cambio de estado esperó a su commit y queda ordenado después) o el cambio ya hizo commit y la respuesta se rechaza (`{ enviar: false, motivo: 'humano' }`); nunca las dos.
Protocolo del worker: **enviar por WhatsApp solo si `registrarMensajeSaliente` devolvió `enviar: true`**, y recién ahí `marcarEstadoEnvio`. Límite: entre ese commit y la llamada HTTP a Meta
puede pasar tiempo (no se puede sostener un lock de base durante un request); una derivación en esa ventana llega después de un mensaje que ya era legítimo. Tests: orden determinista
en las dos direcciones y 20 repeticiones en paralelo de cada carrera.

**Transiciones** (errores `ConversacionError` con `codigo` estable): `derivarConversacion` (worker) `bot → humano` con motivo; repetirla es idempotente (`cambio: false`, no pisa el motivo).
`tomarConversacion` (miembro): desde `bot` (motivo `tomada_manual`) o derivada sin dueño; otro dueño → `ya_tomada`; el mismo dueño, idempotente. `devolverAlBot` (miembro) limpia derivación y dueño;
ya en `bot` → `ya_en_bot`. `responderComoPersona` (cualquier miembro, con la conversación en `humano`) → `no_esta_en_humano` / `fuera_de_ventana`.

**Ventana de 24 h.** `registrarMensajeSaliente` y `responderComoPersona` rechazan texto libre (`texto`, `link_sena`) si `ahora - ultimo_mensaje_cliente_at >= 24 h` (justo a las 24 h ya está cerrada) o si el cliente nunca
escribió; solo `plantilla` pasa. `VENTANA_MENSAJES_MS` **es** `VENTANA_SERVICIO_MS` de `@turnia/core` y la decisión sale de su `ventanaAbierta` (con su tolerancia de 5 min a relojes
adelantados); `validarTelefonoE164` pasa primero por `normalizarTelefonoAR` de core (el `wa_id` sin «+», `011 15…` y `+54 9…` dan el mismo cliente) y solo
acepta otros países si ya vienen en E.164 (lo que exige `cliente_telefono_check`). `src/core-sync.integration.test.ts` lo fija. `ahora` lo aporta quien llama.
**La base también lo hace cumplir (migración `0016_mensaje_ventana_guard.sql`):** `mensaje_validar` rechaza (`mensaje_fuera_de_ventana`, `23514`) un `INSERT` saliente de `texto` o `link_sena` —del bot o de una persona, desde el worker o la app, con SQL directo o no— si `creado_at - ultimo_mensaje_cliente_at` no está en `[-5 min, 24 h)`; las plantillas pasan siempre. La referencia es `creado_at` (por defecto `now()`; las funciones lo fijan con `ahora`): el guard ataja olvidos y bugs, no a un worker que mienta sobre la hora. Va como migración nueva y no editando 0014: el esquema de Drizzle no cambia y quien ya corrió 0014/0015 solo aplica 0016.

**Bandeja (panel).** `listarConversaciones(db, ctx, { estado?, limite? })` (más reciente primero, con cliente y último mensaje, sin clientes borrados) y `obtenerConversacion(db, ctx, id, { limiteMensajes? })`
(últimos N mensajes en orden). El worker lee el historial con `listarMensajesRecientes`.

**Preguntas abiertas para T5.** (1) Resuelta: el bot usa el usuario de servicio del negocio (ver "Identidad del bot"). (2) El historial completo de mensajes (`contenido`) lo lee el worker con el mismo
rol que ya ve tokens: es el modelo aceptado (ver "Worker comprometido" en Pagos).

**Riesgos aceptados.** El worker comprometido puede escribir mensajes del bot, derivar conversaciones y leer el token cifrado de WhatsApp (sin la clave no lo descifra); no puede devolver el control al bot ni
escribir como persona ni cambiar teléfonos. Un owner puede borrar a cualquier cliente de su negocio (es su facultad). El staff puede leer el historial completo de cada conversación del negocio.

Tests: `src/clientes.integration.test.ts`, `src/conversaciones.integration.test.ts`, `src/wa-cuenta.integration.test.ts` y `src/clientes.migracion0014.integration.test.ts` (migra 0000→0013, siembra,
aplica la 0014, compara el catálogo con una base nueva y verifica que `drizzle-kit generate` no encuentra cambios). Setup compartido en `src/test-harness.ts` (no se publica).

### Identidad del bot (integración Fase 5, migración `0015_config_info_bot.sql`)

El motor corre como `turnia_app` bajo `withTenant` y exige un `usuarioId` miembro. El bot usa un **usuario de servicio "Bot" por negocio**:
`usuario` con email `bot+<negocioId>@turnia.invalid` (dominio que nunca recibe correo) y nombre `Bot`, más `membresia` con rol **`staff`**. Hereda todos los
guards del staff: no aplica configuración (`solo_owner`), no borra clientes, no ve otro negocio. `asegurarUsuarioBot(db, negocioId)` (worker) devuelve su
`usuarioId`, creándolo si falta; es idempotente, también en paralelo.

- **No puede iniciar sesión:** no tiene fila en `account` (ni password ni proveedor) ni sesiones, y el email nunca está verificado; Better Auth no tiene con qué
  autenticarlo (credenciales y magic link/reset necesitan correo, que `.invalid` no recibe). Los tests lo comprueban a nivel de base; un test de
  sign-in real con Better Auth pertenece a `apps/web` (este paquete no depende de él).
- **El worker no crea usuarios ni membresías arbitrarios:** la única vía es `public.asegurar_usuario_bot(p_negocio_id uuid)`, `SECURITY DEFINER`
  (`search_path = pg_catalog, public, pg_temp`, `row_security = off`), `REVOKE ALL FROM PUBLIC`, `EXECUTE` solo `turnia_worker`. No recibe email ni rol: solo
  puede crear/devolver el Bot de un negocio que existe, siempre `staff`. El worker sigue sin grants sobre `usuario` ni `membresia`.
- **Nadie lo promueve ni lo reparte:** el trigger `membresia_bot_acotada` (DEFINER) rechaza que un usuario con email de Bot tenga otro rol que `staff` o
  pertenezca a otro negocio (`23514`), también para owners y SQL directo. El trigger `usuario_email_reservado` impide que los roles de la app
  (`turnia_auth`, `turnia_app`, `turnia_worker`) registren o renombren un usuario con un email reservado (nadie puede "ocupar" el Bot de un negocio antes de que
  exista); si aun así existiera con cuenta o sesión, la función no lo adopta (`usuario_bot_invalido`).
- **`membresia_conserva_owner` no cambia:** el Bot es `staff`, no cuenta como owner; un owner puede sacarlo del negocio y se recrea al pedirlo de nuevo.
- **Listas de personas:** hoy no hay listado de miembros en el producto. Un miembro sí ve la fila de `membresia` del Bot (es staff) pero no su `usuario`
  (RLS: solo la propia fila); quien arme un listado de equipo debe excluir los emails que cumplen `^bot\+<uuid>@turnia\.invalid$` (`emailDelBot`).
- **Riesgo aceptado:** un worker comprometido puede actuar como el Bot de cualquier negocio (reservar/cancelar turnos como staff); es el mismo alcance que ya tenía
  con pagos y mensajes. La atribución de `usuario_id` en `mensaje` y `conversacion` sigue siendo solo de personas (el bot escribe como `autor = 'bot'`).

- **Para T5 (worker): autorización por turno.** El Bot es staff y el motor lo deja operar sobre **cualquier** turno del negocio. La `EjecutorTools` del worker **debe comprobar
  `turno.cliente_id` contra el cliente de la conversación** antes de cancelar o reprogramar (con o sin `turnoId`) y responder `turno_no_encontrado` si no coincide; ni la base ni el modelo
  lo impiden («cancelá el turno de Juan»).

Tests: `src/bot-usuario.integration.test.ts`.

## Configuración (Fase 3 · T2)

`src/config.ts` (exportado desde `@turnia/db`) lee y aplica la configuración completa del negocio con la
forma `ConfigNegocio` de `@turnia/core` (identidad por `clave`, sin IDs de base). Todo corre bajo
`withTenant`.

- `leerConfig(db, ctx)` → `{ config, version }`. Cualquier miembro puede leer; quien no es miembro recibe
  `ConfigError` `sin_acceso`. Un negocio sin `config_turnos` ni filas devuelve `configVacia()`.
- `aplicarConfig(db, ctx, { propuesta, versionEsperada })` → `{ version, cambios, desactivados }`, en UNA
  transacción (todo o nada):
  1. Solo un `owner` del negocio activo (`es_owner`); si no, `solo_owner` (nunca un `42501` crudo).
  2. `propuesta` (entrada no confiable) se valida con `ConfigNegocioSchema`; si falla,
     `propuesta_invalida` con `mensajes` en español (`ruta: mensaje`) y no se escribe nada.
  3. Un `pg_advisory_xact_lock` por negocio serializa los `aplicarConfig` concurrentes; si la config guardada
     ya no tiene `versionEsperada`, `version_desactualizada` y no se escribe nada. Con la misma versión de
     partida, exactamente un aplicar gana.
  4. Reconcilia por `clave` `config_turnos`, `servicio`, `profesional`, `profesional_servicio`,
     `franja_horaria` (negocio y propias) y `bloqueo`: solo se escriben las filas que difieren, así que los
     IDs de lo que no cambia se conservan. `cambios` es `diffConfig(guardada, propuesta)`.
- **Bajas con turnos.** Un servicio o profesional que la propuesta quita se borra solo si ningún turno lo
  referencia; si tiene turnos (futuros o pasados: la FK de `turno` no permite borrarlo y el historial se
  conserva) queda con `activo = false` y se informa en `desactivados` (`{ entidad, clave, nombre,
  turnosFuturos }`). Los turnos nunca se borran ni se reescriben. Una config leída después lo muestra
  inactivo, y volver a proponerla sin él vuelve a listarlo como baja (sigue inactivo).
- **Errores.** Todos son `ConfigError` con `codigo` estable (`solo_owner`, `sin_acceso`,
  `version_desactualizada`, `propuesta_invalida`, `error_base`). Cualquier error de la base se traduce a
  `error_base` con un mensaje genérico (`traducirErrorConfig`): nunca se filtra SQL, SQLSTATE ni nombres de
  constraints.

**Versión.** `version` es el SHA-256 (32 hex) de la config canónica leída (`versionDe`): cambia cuando
cambia CUALQUIER fila de configuración, incluso por SQL directo, y no necesita columna ni contador. Dos
estados con el mismo contenido comparten versión (inofensivo: la versión solo evita aplicar una propuesta
armada sobre contenido que ya no está).

**Forma canónica** (`canonicalizarConfig`; la devuelve `leerConfig` y se aplica a la propuesta antes de
diffear): colecciones ordenadas por `clave` (también `servicios` de cada profesional), días en orden de
semana y sin días vacíos, francos en orden de semana, bloqueos de medianoche a medianoche en forma de fecha
(`"2030-12-24"` = día completo, inclusive), sin duplicados.

**Esquema (`0011_config_claves.sql`).** `servicio.clave` y `profesional.clave` (`NOT NULL`, única por
negocio, forma de slug); las filas existentes se rellenan de forma determinista desde el nombre (sin tildes ni diacríticos latinos como ç, ã, õ, ü, ñ;
los repetidos dentro de un negocio llevan `-<8 hex del id>`), y las filas nuevas sin clave reciben un valor
aleatorio. `profesional.dias_franco` (francos semanales, 0 = domingo) y `profesional.horarios_propios`
(las franjas propias, aunque no haya ninguna, reemplazan las del negocio; la migración lo deja en `true` para
todo profesional que ya tenía franjas propias, así `leerConfig` las muestra y un aplicar no las borra). `reservas.ts` ahora respeta
ambos al calcular la disponibilidad. La migración levanta `FORCE ROW LEVEL SECURITY` de `servicio`,
`profesional` y `franja_horaria` solo mientras rellena (corre en una transacción como dueño de las tablas) y lo restablece.

**Bloqueos.** Se guardan como instantes en la zona del negocio: `"AAAA-MM-DD"` es el día completo (desde las
00:00 hasta las 00:00 del día siguiente) y `"AAAA-MM-DDTHH:MM"` un tramo con hora. Identidad: profesional +
desde + hasta (el motivo se actualiza). Los bloqueos que la propuesta no incluye se borran.

**Info del negocio (Fase 5 · S8, migración 0015).** `ConfigNegocio.info` (dirección, cómo llegar, medios de pago, datos útiles) se guarda en
`config_turnos.info` (`jsonb`, `NULL` = sin cargar). Se eligió una columna jsonb y no tablas normalizadas porque la info es un documento chico que se
reemplaza entero, la forma exacta ya la valida `InfoNegocioSchema` de `@turnia/core` (una sola fuente de verdad, sin duplicar sus reglas en CHECKs) y
entra en la misma fila, transacción y hash de versión que el resto de `config_turnos`. La base solo exige `CHECK config_turnos_info_check` (objeto
JSON de hasta 64 KB). Forma canónica: medios de pago en el orden de la lista cerrada, `datosUtiles` por pregunta; una info vacía equivale a ausente (`leerConfig`
no la devuelve y la versión es la misma que sin info). `aplicarConfig` la valida con el esquema de core (`propuesta_invalida` con mensajes en español, sin
escribir nada), solo para owners; una propuesta sin `info` borra la guardada. Una info corrupta en la base (editada a mano) da `error_base`.
Tests: `src/config-info.integration.test.ts` (incluye el upgrade 0014 → 0015 con datos).

Un `leerConfig`/`aplicarConfig` con un `usuarioId` o `negocioId` que no es UUID devuelve `sin_acceso`.

Tests: `src/config.integration.test.ts` y `src/config.migracion.integration.test.ts` (migración sobre datos
de la 0010: backfill, migrador dueño no superusuario, migrador sin permisos).

## Panel y alertas (Fase 6 · T2)

Alertas por WhatsApp al celular del dueño, recordatorios del día anterior, "¿Vino?" y los datos para las métricas (migración
`0019_panel_alertas.sql`; repositorio en `src/alertas.ts` y `src/panel.ts`, exportado desde `@turnia/db`). Sin Meta todavía: la base y estas funciones
no mandan nada; quien las llama (web, worker) encola y envía. Como la 0018 ya está en main no se editó ninguna migración anterior: tablas nuevas, un
índice nuevo y grants nuevos. **Instantes:** `ahora` lo aporta quien llama (la base no tiene reloj), **salvo la verificación del celular**, que usa el reloj
de la base a propósito (ver abajo). Todas las tablas nuevas tienen RLS `ENABLE` + `FORCE`.

**Esquema.**

| Tabla | Contenido |
|---|---|
| `alertas_negocio` | 1:1 con `negocio` (la fila se crea al primer guardado; sin fila rigen los valores por defecto). Toggles `sena_recibida`, `turno_cancelado`, `resumen_diario` (+ `resumen_diario_hora`), `resumen_semanal` (+ `_dia` 0 = domingo … 6, + `_hora`), `algo_anda_mal`, más `recordatorio_hora` (S8: hora local del recordatorio, 10 por defecto; no estaba en el pedido pero S8 la hace configurable). Horas 0–23 con CHECK. `celular_dueno` (E.164, CHECK), `celular_verificado_at` y el código en curso: `codigo_hash` (HMAC-SHA256 hex, 64), `codigo_expira_at`, `codigo_intentos` (0–5), `codigo_pedido_at`. Defaults: seña, cancelación y "algo anda mal" activos; resumen diario activo a las 8; semanal apagado (lunes 9). |
| `notificacion_enviada` | `negocio_id`, `tipo` (`recordatorio`, `sena_recibida`, `turno_cancelado`, `resumen_diario`, `resumen_semanal`, `algo_anda_mal`, `verificacion`), `clave` (1–200: id del turno, fecha local `AAAA-MM-DD`, id del pago, `claveEnvio` de la verificación…), `enviado_at`. `UNIQUE (negocio_id, tipo, clave)`. |
| `confirmacion_turno` | `turno_id` (PK; FK compuesta `(turno_id, negocio_id)`), `negocio_id`, `confirmado_at`: el cliente tocó "Confirmo" en el recordatorio. Se eligió una tabla aparte y no una columna de `turno` para no tocar la máquina de estados de `turno_validar()` (el turno sigue `reservado`: no existe un estado "confirmado"). |
| `turno_reservado_fin_idx` | Índice parcial sobre `turno(fin) WHERE estado = 'reservado'` para el autocompletado. |

**Permisos** (grants por columna; los `INSERT` del código nombran sus columnas):

| Tabla | `turnia_app` | `turnia_worker` |
|---|---|---|
| `alertas_negocio` | **Solo owners** del negocio activo (política `es_owner`): `SELECT` de todo menos el código; `INSERT`/`UPDATE` de toggles, horas y `celular_dueno`. El staff ve 0 filas y recibe `42501` al escribir. **Nadie** tiene grant sobre `codigo_hash`, `codigo_expira_at`, `codigo_intentos`, `codigo_pedido_at`, `codigo_pedido_id`, `codigo_pedidos`, `codigo_pedidos_desde` ni `celular_verificado_at` (ni el owner: si leyera el hash adivinaría offline los 6 dígitos y "verificaría" un celular que no tiene). Sin `DELETE`. | `SELECT` de preferencias, `celular_dueno` y `celular_verificado_at`; **nunca** el código. No escribe. |
| `notificacion_enviada` | `SELECT` (miembros, solo su negocio); sin escritura. | `SELECT` e `INSERT (negocio_id, tipo, clave, enviado_at)`; sin `UPDATE` ni `DELETE` (una clave reclamada no se reabre). |
| `confirmacion_turno` | `SELECT` (miembros). | `SELECT` e `INSERT`; el trigger `confirmacion_turno_validar` exige un turno `reservado` de ese negocio (`confirmacion_turno_reservado`, `23514`). |
| otras (nuevos grants del worker) | — | `config_turnos (negocio_id, zona_horaria)` (la hora local de cada negocio), `profesional (id, negocio_id, nombre)` y `turno (cliente_nombre)` (resumen del día). Sigue sin ver `precio`, `cliente_telefono` ni `ocupado_hasta` del turno (`created_at` desde la 0020, ver T4). |

**Preferencias (S3, S7).** `leerAlertas(db, ctx)` → `{ preferencias, celular, celularVerificadoAt, celularVerificado }` para cualquier miembro: las
preferencias salen de la función definer `alertas_preferencias()` (el staff las ve; sin fila devuelve los defaults) y el celular solo lo ve el owner (`null`
para el staff, que únicamente sabe si está verificado). `guardarAlertas(db, ctx, cambios)` (owner; `solo_owner` para el staff) guarda solo los campos que
vienen, valida horas, día y celular (se normaliza con `validarTelefonoE164`) y devuelve lo guardado. Un trigger (`alertas_negocio_validar`) **reinicia la
verificación y el código en curso cuando cambia el celular** (también al quitarlo); guardar el mismo número no. `codigo_pedido_at` y el tope diario se conservan: cambiar de
número no salta la espera entre pedidos ni el tope.

**Verificación del celular (S6).** La web **solo pide**; el **worker** genera y manda el código; el owner **confirma**. Tres funciones `SECURITY DEFINER` (`search_path = pg_catalog, public, pg_temp`, `row_security = off`,
`REVOKE ALL FROM PUBLIC`) son la única vía que escribe el código; el owner **no puede elegir ni leer el hash** (sin grants sobre `codigo_hash`, `codigo_expira_at`, `codigo_intentos`, `codigo_pedido_*`, `celular_verificado_at`).

1. `pedirVerificacionCelular(db, ctx)` (owner, `turnia_app`; `alertas_pedir_verificacion()` sin argumentos): registra el pedido y devuelve `{ pedidoId, pedidoAt }`. **No hay código ni hash todavía.** Un pedido nuevo invalida el código anterior.
   Reglas con el **reloj de la base**: `sin_celular`, `ya_verificado`, `demasiado_pronto` (60 s entre pedidos) y `limite_diario` (**5 pedidos por negocio por ventana de 24 h**, `VERIFICACION_PEDIDOS_DIARIOS_MAXIMO`; cambiar el celular no reinicia ni la
   espera ni el tope). Después la web encola el job con **solo ids** (contrato en `@turnia/core`, `panel/verificacion-celular.ts`): cola `whatsapp`, job `enviar-codigo-verificacion-celular`
   (`JOB_ENVIAR_CODIGO_VERIFICACION`), payload `{ negocioId, pedidoId }` (`PayloadVerificacionCelular`, estricto), `jobId = verificacion-<pedidoId>`, 3 intentos; `encolarVerificacionCelular(cola, payload)`.
2. `generarVerificacionCelular(db, { negocioId, pedidoId }, { secreto? })` (**worker**, `turnia_worker`; `alertas_generar_verificacion(negocio, pedido, celular, hash)`, `EXECUTE` solo del worker): genera el código de 6 dígitos con
   `crypto.randomInt` (CSPRNG), calcula `HMAC-SHA256(secreto, "<negocioId>:<celular>:<código>")` (`hashDeCodigoVerificacion`) y la base guarda **solo ese hash** con vencimiento a **10 min** (reloj de la base) y 0 intentos. La base nunca ve el código en
   claro ni el secreto. Devuelve `{ resultado: "ok", codigo, celular, expiraAt, claveEnvio }` (el job reclama `reclamarNotificacion({ tipo: "verificacion", clave: claveEnvio })` y manda el código por el WhatsApp del negocio **solo si `nuevo`**; no
   debe loguear el código), o `no_vigente` (hay otro pedido más nuevo, cambió el celular, ya se verificó o el pedido tiene más de 10 min) o `ya_generado` (reintento del job: una sola vez por pedido; si el envío falla, el dueño pide otro).
3. `confirmarCelular(db, ctx, codigo, { secreto? })` (owner): hashea el código con el **mismo secreto** y la base compara bajo `FOR UPDATE` (12 intentos simultáneos dan exactamente 5 `codigo_incorrecto` y el resto `intentos_agotados`), **cuenta el intento antes de
   comparar** y compara sin cortocircuito (`comparar_constante`). El resultado se **devuelve** desde la función (si lanzara, el rollback desharía el conteo) y recién después se traduce a `AlertasError`: `codigo_incorrecto` (con `intentosRestantes`),
   `codigo_expirado`, `intentos_agotados`, `sin_codigo` (también mientras el worker todavía no generó el código). Con éxito fija `celular_verificado_at` y borra el código. Formato inválido → `datos_invalidos`, sin gastar intento. Máximo 5 intentos por código.
- **Secreto del servidor:** `ALERTAS_CODIGO_SECRET` (o `{ secreto }`), el mismo en la web y el worker, **nunca en la base**. Es **obligatorio** (≥ 16 caracteres) salvo con `NODE_ENV` explícitamente `development` o `test` (cualquier otro valor, o sin definir, falla cerrado) y su falta es `secreto_faltante` en pedir, generar y confirmar
  (falla cerrado antes de tocar la base ni gastar el tope); con `NODE_ENV=development|test` se usa un secreto de desarrollo fijo. Con él, ni quien lea la base puede adivinar los 6 dígitos desde el hash, y un owner con SQL propio no puede fabricar un hash válido para `confirmar`.
- **El reloj es el de la base** (pedido, vencimiento, espera, tope): son decisiones de seguridad y un owner con SQL propio no puede pasar un `ahora` falso. Los tests mueven `codigo_expira_at`/`codigo_pedido_at` con SQL de administrador.
- **Riesgo aceptado:** el worker es de confianza: con SQL propio podría llamar `alertas_generar_verificacion` con un hash que él conoce y luego confirmar el código. El worker no es un rol de usuario final; lo que se cierra es el camino del owner.

**Una sola vez (S3, S8).** `reclamarNotificacion(db, { negocioId, tipo, clave, ahora })` (worker) → `{ nuevo }`: `INSERT … ON CONFLICT DO NOTHING` sobre `UNIQUE (negocio_id, tipo, clave)`. Con cientos de reclamos
simultáneos exactamente uno recibe `nuevo: true` (test con 20). Semántica **"como máximo una vez"**: reclamar **antes** de enviar y enviar solo si `nuevo`; si el envío falla definitivamente la fila ya está
(el job no reintenta solo; una alerta perdida es mejor que un mensaje de pago duplicado). `notificacionEnviada(db, clave)` consulta sin escribir. Claves sugeridas: `recordatorio` = id del turno (`claveRecordatorio`),
`resumen_diario` = fecha local del negocio, `resumen_semanal` = fecha del lunes, `sena_recibida` = id del pago, `turno_cancelado` = id del turno, `algo_anda_mal` = `<causa>:<fecha>`, `verificacion` = `claveEnvio`.

**Marcar "¿Vino?" y autocompletado (S9).**

- `marcarAsistencia(db, ctx, { turnoId, estado: "completado" | "ausente", ahora })` (cualquier miembro, `turnia_app` bajo RLS; **la firma lleva `ahora`** porque "pasado" se decide con el reloj inyectado):
  solo `reservado` del negocio activo que ya empezó (`inicio <= ahora`; uno que empieza justo ahora se puede marcar). Errores `ReservaError`: `turno_no_encontrado` (inexistente, de otro negocio o sin ser miembro), `turno_futuro`, `turno_no_marcable`
  (cancelado, `pendiente_sena` o ya marcado al revés; `ReservaCodigo` suma esos dos códigos). Repetir la misma marca es idempotente (`cambio: false`). `completado` y `ausente` son finales (`turno_validar`, sin cambios). No toca pagos: la seña de un ausente se queda en el negocio.
  **Riesgo aceptado:** la base **no** impide que un miembro (o el worker) con SQL propio marque un turno futuro como `completado`/`ausente`: la base no tiene el reloj de la app (`ahora` se inyecta). `turno_futuro` lo exige la app; el camino soportado es esta función.
- `autocompletarVencidos(db, { ahora, limite })` (worker) → `{ completados: [{ turnoId, negocioId }], hayMas }`: pasa a `completado` los `reservado` con `fin + 48 h <= ahora` (**exactamente 48 h ya cuenta**, un milisegundo menos no; `AUTOCOMPLETAR_HORAS`), por lotes de `limite` (1–1000), más viejos primero,
  `FOR UPDATE SKIP LOCKED` (corridas simultáneas y una persona marcando el mismo turno no se pisan: gana una; la otra recibe `turno_no_marcable` o el turno ya no aparece). Nunca toca `pendiente_sena`, `cancelado`, `completado` ni `ausente`. Repetir mientras `hayMas`.

**Recordatorios (S8).** `turnosParaRecordar(db, { desde, hasta, limite? })` (worker): turnos `reservado` con inicio en `[desde, hasta)` de clientes no borrados **que todavía no tienen su `notificacion_enviada` de tipo `recordatorio` con clave = id del turno**, por inicio, con lo que el job necesita: cliente (id,
teléfono, nombre), `conversacionId` (nulo si el cliente aún no escribió) y `ultimoMensajeClienteAt` (decide texto libre o plantilla), nombres de servicio, profesional y negocio, `zonaHoraria` y `recordatorioHora`. Solo turnos con `cliente_id` (los cargados a mano sin cliente no tienen un teléfono confiable).
El teléfono sale de `cliente`, no de `turno` (el worker sigue sin `turno.cliente_telefono`). Un turno ya confirmado igual se recuerda. La respuesta del cliente:
`registrarConfirmacionRecordatorio(db, { turnoId, clienteId, ahora })` → `confirmado | ya_confirmado | turno_no_reservado | turno_ya_empezo | turno_no_encontrado` (rechaza `turno_ya_empezo` si `ahora >= inicio`: ya no se confirma la asistencia; **exige el `clienteId` de la conversación**: el id del turno viaja en el botón y no es una credencial; bloquea el turno `FOR UPDATE` como el resto de los caminos). **Cancelar** es el `cancelarTurno` de siempre con
`quienCancela: "cliente"` llamado como el Bot (regla de seña de S8 incluida); no hay función nueva.

**Lecturas del worker para los jobs.** `leerAlertasDelNegocio(db, negocioId)` (preferencias, celular, `celularVerificado`, zona; **solo se le escribe al celular si está verificado**) y `listarNegociosParaResumenes(db, { limite, despuesDe? })` (negocios con celular verificado y algún resumen activo, por id; el job decide con
`zonaHoraria` si ya es la hora). `leerResumenDelDia(db, { negocioId, desde, hasta })` → `{ negocioNombre, turnos (reservados del día con cliente, servicio, profesional y `confirmado`, hasta 200), pendientesSena, hayMas }`, o `null` si el negocio no existe; el día local lo calcula quien llama.

**Métricas (S2, S10).** `leerDatosMetricas(db, ctx, { desde, hasta })` (cualquier miembro, `turnia_app` bajo RLS; un negocio ajeno o un no miembro recibe todo vacío; rango máximo 400 días) devuelve **datos crudos, sin calcular**: `turnos` (id, estado, inicio, fin, precio, senaMonto, clienteId, profesionalId, servicioId) que empiezan en el
rango; `pagos` aprobados o reembolsados con su aprobación o reembolso en el rango (monto, estado, `aprobadoAt`, `reembolsadoAt`, `reembolsoMotivo`); `franjas`, `bloqueos` que se solapan, `feriados` (±1 día), `profesionales` (activo, `diasFranco`, `horariosPropios`) y `config` (zona, `atiendeFeriados`) para la capacidad; y
`clientesPrimerTurno` (el primer turno reservado/completado/ausente de cada cliente con turnos en el rango, mirando **toda** la historia, para separar nuevos de recurrentes sin traer años de turnos). Los tipos son locales: `@turnia/core` define su forma de entrada en T1 y la integración mapea estos campos.

**Riesgos aceptados.** Un worker comprometido puede reclamar (o no reclamar) notificaciones, registrar confirmaciones de turnos `reservado` y leer el celular del dueño y los nombres de clientes del día; no lee el código de verificación, no verifica celulares, no escribe preferencias. Un owner puede cargar **cualquier** celular, pero solo queda verificado quien reciba el código (con el límite de 6 dígitos de arriba). `notificacion_enviada` crece sin tope (una fila por aviso): purgar lo viejo es una tarea de mantenimiento pendiente (hay un índice por `enviado_at`).

Tests: `src/alertas.integration.test.ts` (matriz owner/staff/worker, verificación, una sola vez, confirmación), `src/panel.integration.test.ts` (asistencia, autocompletado, recordatorios, métricas, resumen) y `src/panel.migracion0019.integration.test.ts` (migra 0000→0018, siembra, aplica la 0019, compara el catálogo con una base nueva y verifica que
`drizzle-kit generate` no encuentra cambios). Helpers de siembra en `src/test-harness.ts` (no se publica).


## Panel y alertas, worker (Fase 6 · T4)

Migración `0020_panel_worker.sql` (la 0019 ya está en main y no se tocó) y `src/panel-worker.ts` (exportado desde `@turnia/db`), para los jobs de `apps/worker`:

- **Quién canceló.** `turno.cancelado_por` (`cliente` | `negocio` | `reprogramacion`) y `turno.cancelado_estado_previo` (`reservado` | `pendiente_sena`), ambas nulas o ambas con valor (CHECK `turno_cancelado_por_check`). Las escribe `cancelarTurno` (con su `quienCancela`) y `reprogramarTurno` (`reprogramacion`) en la misma transacción que el cambio de estado: cualquier origen (panel, bot, botón del recordatorio) queda registrado sin que el llamador avise. Un trigger (`turno_cancelado_por_validar`, `turno_cancelado_por_inmutable`) las deja fijarse solo en el UPDATE que cancela (con el estado previo real) y las vuelve inmutables después, para cualquier rol. Los vencimientos por falta de pago (`vencerPendientes`) las dejan nulas. Grant al worker: `SELECT (created_at, cancelado_por, cancelado_estado_previo)` sobre `turno`.
- **Lecturas del worker** (`turnia_worker`, sin tenant, ya filtradas a «se puede avisar»: alerta encendida, celular verificado y sin reclamar en `notificacion_enviada`): `listarCancelacionesParaAlertar` (turnos que estaban `reservado`, cancelados por cliente o negocio, con el estado de su pago para decir qué pasó con la seña), `listarSenasParaAlertar` (señas aprobadas de turnos `reservado`), `ultimoMensajeDeTelefono` (ventana de 24 h con el dueño: último mensaje del cliente con ese teléfono) y `asegurarConversacionDeCliente` (crea la conversación, sin mensajes, de un cliente cargado a mano para poder recordarle su turno).
- **`turnosParaRecordar`** ahora devuelve `reservadoEn` (el más tardío entre `turno.created_at` y la aprobación de su seña: un turno reprogramado hereda la seña vieja pero nace ahora) y admite `despues: { inicio, turnoId }` para paginar.
- **Avisos del sistema.** `mensaje_validar()` (autor `sistema`) acepta además las claves `recordatorio-<uuid>` (el recordatorio) y `recordatorio-resp-<uuid>` (la respuesta a sus botones): salen aunque una persona tenga la conversación, con la ventana de 24 h y el cliente borrado igual que el link de la seña.

Tests: `src/panel-worker.integration.test.ts`.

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

## Producción: roles y migraciones

- **`scripts/bootstrap-roles.sql`** (una vez por base, idempotente; ver `docs/DEPLOY.md` paso 4): lo corre un administrador con psql ≥ 15. Crea los roles de grupo `turnia_app` / `turnia_auth` / `turnia_worker`; los cinco logins (migrador, app, auth, worker y bot; `GRANT` a su grupo; passwords por variables de entorno `TURNIA_*_PASSWORD`, nunca en el archivo); deja a los de runtime sin `SUPERUSER` ni `BYPASSRLS`; pone la base a nombre del migrador (dueño de tablas, tipos enum y funciones, y con `CREATE` para `btree_gist`); `REVOKE TEMPORARY ON DATABASE ... FROM PUBLIC` y `REVOKE CREATE ON SCHEMA public FROM PUBLIC`; y verifica el resultado. Lo cubre `src/bootstrap-roles.integration.test.ts` (corre el script dos veces contra una base `wrk_boot_*`, migra toda la cadena como migrador y comprueba atributos de rol, membresías, TEMPORARY y CREATE; necesita `psql` ≥ 15 en el PATH, si no se omite con un aviso).
- **El migrador necesita `BYPASSRLS`** (no superusuario): la `0009` inserta los feriados en una tabla con `FORCE ROW LEVEL SECURITY` sin política de escritura, que solo un rol que saltea RLS puede llenar. Nunca es un login de runtime.
- **`MIGRATOR_DATABASE_URL`:** `src/migrate.ts` la usa; en producción es obligatoria (no cae a `DATABASE_URL`, que es el login de `turnia_app` y no puede migrar). Fuera de producción cae a `DATABASE_URL`. `pnpm --filter @turnia/db db:migrate:prod` corre `node dist/migrate.js` (requiere `pnpm build`).
- **Arranque:** `verificarLoginsRuntime` (`src/rol-runtime.ts`) consulta `pg_roles` por `current_user` y rechaza logins `SUPERUSER`/`BYPASSRLS`; lo llaman la web y el worker al arrancar en producción.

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
