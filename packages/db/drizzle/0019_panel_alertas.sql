CREATE TABLE "alertas_negocio" (
	"negocio_id" uuid PRIMARY KEY NOT NULL,
	"sena_recibida" boolean DEFAULT true NOT NULL,
	"turno_cancelado" boolean DEFAULT true NOT NULL,
	"resumen_diario" boolean DEFAULT true NOT NULL,
	"resumen_diario_hora" smallint DEFAULT 8 NOT NULL,
	"resumen_semanal" boolean DEFAULT false NOT NULL,
	"resumen_semanal_dia" smallint DEFAULT 1 NOT NULL,
	"resumen_semanal_hora" smallint DEFAULT 9 NOT NULL,
	"algo_anda_mal" boolean DEFAULT true NOT NULL,
	"recordatorio_hora" smallint DEFAULT 10 NOT NULL,
	"celular_dueno" text,
	"celular_verificado_at" timestamp with time zone,
	"codigo_hash" text,
	"codigo_expira_at" timestamp with time zone,
	"codigo_intentos" smallint DEFAULT 0 NOT NULL,
	"codigo_pedido_at" timestamp with time zone,
	"codigo_pedido_id" uuid,
	"codigo_pedidos" smallint DEFAULT 0 NOT NULL,
	"codigo_pedidos_desde" timestamp with time zone,
	"actualizado_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alertas_resumen_diario_hora_check" CHECK ("alertas_negocio"."resumen_diario_hora" BETWEEN 0 AND 23),
	CONSTRAINT "alertas_resumen_semanal_dia_check" CHECK ("alertas_negocio"."resumen_semanal_dia" BETWEEN 0 AND 6),
	CONSTRAINT "alertas_resumen_semanal_hora_check" CHECK ("alertas_negocio"."resumen_semanal_hora" BETWEEN 0 AND 23),
	CONSTRAINT "alertas_recordatorio_hora_check" CHECK ("alertas_negocio"."recordatorio_hora" BETWEEN 0 AND 23),
	CONSTRAINT "alertas_celular_check" CHECK ("alertas_negocio"."celular_dueno" IS NULL OR "alertas_negocio"."celular_dueno" ~ '^[+][1-9][0-9]{7,14}$'),
	CONSTRAINT "alertas_verificado_check" CHECK ("alertas_negocio"."celular_verificado_at" IS NULL OR "alertas_negocio"."celular_dueno" IS NOT NULL),
	CONSTRAINT "alertas_codigo_check" CHECK (("alertas_negocio"."codigo_hash" IS NULL) = ("alertas_negocio"."codigo_expira_at" IS NULL)
        AND ("alertas_negocio"."codigo_hash" IS NULL OR "alertas_negocio"."codigo_hash" ~ '^[0-9a-f]{64}$')
        AND "alertas_negocio"."codigo_intentos" BETWEEN 0 AND 5),
	CONSTRAINT "alertas_pedidos_check" CHECK ("alertas_negocio"."codigo_pedidos" BETWEEN 0 AND 5)
);
--> statement-breakpoint
CREATE TABLE "confirmacion_turno" (
	"turno_id" uuid PRIMARY KEY NOT NULL,
	"negocio_id" uuid NOT NULL,
	"confirmado_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notificacion_enviada" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"tipo" text NOT NULL,
	"clave" text NOT NULL,
	"enviado_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notificacion_enviada_unique" UNIQUE("negocio_id","tipo","clave"),
	CONSTRAINT "notificacion_enviada_tipo_check" CHECK ("notificacion_enviada"."tipo" IN ('recordatorio', 'sena_recibida', 'turno_cancelado', 'resumen_diario', 'resumen_semanal', 'algo_anda_mal', 'verificacion')),
	CONSTRAINT "notificacion_enviada_clave_check" CHECK (length("notificacion_enviada"."clave") BETWEEN 1 AND 200)
);
--> statement-breakpoint
ALTER TABLE "alertas_negocio" ADD CONSTRAINT "alertas_negocio_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmacion_turno" ADD CONSTRAINT "confirmacion_turno_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmacion_turno" ADD CONSTRAINT "confirmacion_turno_turno_fk" FOREIGN KEY ("turno_id","negocio_id") REFERENCES "public"."turno"("id","negocio_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notificacion_enviada" ADD CONSTRAINT "notificacion_enviada_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notificacion_enviada_enviado_idx" ON "notificacion_enviada" USING btree ("enviado_at");--> statement-breakpoint
CREATE INDEX "turno_reservado_fin_idx" ON "turno" USING btree ("fin") WHERE "turno"."estado" = 'reservado';
--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- 0019 (Fase 6 · T2): alertas por WhatsApp al celular del dueno, recordatorios y registro de lo enviado.
-- Todo lo anterior (0000-0018) esta mergeado y no se toca: tablas nuevas, un indice nuevo y grants nuevos.
-- ---------------------------------------------------------------------------
ALTER TABLE alertas_negocio ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE alertas_negocio FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE notificacion_enviada ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE notificacion_enviada FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE confirmacion_turno ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE confirmacion_turno FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- alertas_negocio · turnia_app: SOLO owners del negocio activo, y sin tocar nunca el codigo de verificacion
-- (hash, vencimiento, intentos, pedido): esas columnas no tienen grant, las escriben las funciones definer de abajo.
-- Si el owner leyera el hash podria adivinar offline los 6 digitos y "verificar" un celular que no tiene, y si lo
-- escribiera (o eligiera el hash al pedir) podria verificar cualquier celular sin recibir un codigo.
GRANT SELECT (negocio_id, sena_recibida, turno_cancelado, resumen_diario, resumen_diario_hora, resumen_semanal,
              resumen_semanal_dia, resumen_semanal_hora, algo_anda_mal, recordatorio_hora, celular_dueno,
              celular_verificado_at, actualizado_at)
  ON alertas_negocio TO turnia_app;
--> statement-breakpoint
GRANT INSERT (negocio_id, sena_recibida, turno_cancelado, resumen_diario, resumen_diario_hora, resumen_semanal,
              resumen_semanal_dia, resumen_semanal_hora, algo_anda_mal, recordatorio_hora, celular_dueno)
  ON alertas_negocio TO turnia_app;
--> statement-breakpoint
GRANT UPDATE (sena_recibida, turno_cancelado, resumen_diario, resumen_diario_hora, resumen_semanal,
              resumen_semanal_dia, resumen_semanal_hora, algo_anda_mal, recordatorio_hora, celular_dueno,
              actualizado_at)
  ON alertas_negocio TO turnia_app;
--> statement-breakpoint
CREATE POLICY alertas_negocio_select ON alertas_negocio FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY alertas_negocio_insert ON alertas_negocio FOR INSERT TO turnia_app
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY alertas_negocio_update ON alertas_negocio FOR UPDATE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint

-- alertas_negocio · turnia_worker: lee preferencias y celular para mandar las alertas; NUNCA el codigo de verificacion
-- (ni hash, ni vencimiento, ni intentos) y no escribe la tabla: el hash lo guarda solo `alertas_generar_verificacion`.
-- El codigo en claro lo genera el worker (CSPRNG), va por WhatsApp al celular y no pasa por la base ni por la cola.
GRANT SELECT (negocio_id, sena_recibida, turno_cancelado, resumen_diario, resumen_diario_hora, resumen_semanal,
              resumen_semanal_dia, resumen_semanal_hora, algo_anda_mal, recordatorio_hora, celular_dueno,
              celular_verificado_at, actualizado_at)
  ON alertas_negocio TO turnia_worker;
--> statement-breakpoint
CREATE POLICY alertas_negocio_worker_select ON alertas_negocio FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint

-- Cambiar el celular invalida la verificacion y el codigo en curso (un codigo enviado al numero viejo no verifica el nuevo).
-- `codigo_pedido_at`, `codigo_pedidos` y `codigo_pedidos_desde` se conservan a proposito: cambiar de numero no reinicia ni la
-- espera entre pedidos ni el tope diario (si no, un owner lo esquivaria cambiando el celular).
CREATE FUNCTION public.alertas_negocio_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.negocio_id IS DISTINCT FROM OLD.negocio_id THEN
    RAISE EXCEPTION 'alertas_negocio %: negocio_id is immutable', OLD.negocio_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'alertas_negocio_inmutable';
  END IF;
  IF NEW.celular_dueno IS DISTINCT FROM OLD.celular_dueno THEN
    NEW.celular_verificado_at := NULL;
    NEW.codigo_hash := NULL;
    NEW.codigo_expira_at := NULL;
    NEW.codigo_intentos := 0;
    NEW.codigo_pedido_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER alertas_negocio_validar
  BEFORE UPDATE ON alertas_negocio
  FOR EACH ROW EXECUTE FUNCTION public.alertas_negocio_validar();
--> statement-breakpoint

-- Comparacion de hashes sin cortocircuito: recorre siempre todos los caracteres y acumula la diferencia.
-- Helper interno: nadie mas que las funciones definer de abajo la llama.
CREATE FUNCTION public.comparar_constante(a text, b text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_diff integer;
  v_len integer;
  i integer;
BEGIN
  IF a IS NULL OR b IS NULL THEN
    RETURN false;
  END IF;
  v_diff := abs(length(a) - length(b));
  v_len := greatest(length(a), length(b));
  FOR i IN 1..v_len LOOP
    v_diff := v_diff | (ascii(substr(a, i, 1)) # ascii(substr(b, i, 1)));
  END LOOP;
  RETURN v_diff = 0;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.comparar_constante(text, text) FROM PUBLIC;
--> statement-breakpoint

-- Preferencias para CUALQUIER miembro (el staff las ve para saber que esta activo; nunca el celular ni el codigo).
-- Sin fila devuelve los valores por defecto. Sin contexto de tenant o sin ser miembro no devuelve filas.
CREATE FUNCTION public.alertas_preferencias()
RETURNS TABLE (
  sena_recibida boolean,
  turno_cancelado boolean,
  resumen_diario boolean,
  resumen_diario_hora smallint,
  resumen_semanal boolean,
  resumen_semanal_dia smallint,
  resumen_semanal_hora smallint,
  algo_anda_mal boolean,
  recordatorio_hora smallint,
  celular_verificado boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $$
DECLARE
  v_negocio uuid := public.app_setting_uuid('app.negocio_id');
BEGIN
  IF v_negocio IS NULL OR NOT public.es_miembro(v_negocio) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT COALESCE(a.sena_recibida, true),
         COALESCE(a.turno_cancelado, true),
         COALESCE(a.resumen_diario, true),
         COALESCE(a.resumen_diario_hora, 8::smallint),
         COALESCE(a.resumen_semanal, false),
         COALESCE(a.resumen_semanal_dia, 1::smallint),
         COALESCE(a.resumen_semanal_hora, 9::smallint),
         COALESCE(a.algo_anda_mal, true),
         COALESCE(a.recordatorio_hora, 10::smallint),
         (a.celular_verificado_at IS NOT NULL)
  FROM (SELECT 1) AS uno
  LEFT JOIN public.alertas_negocio AS a ON a.negocio_id = v_negocio;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.alertas_preferencias() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.alertas_preferencias() TO turnia_app;
--> statement-breakpoint

-- PEDIR (owner): registra un pedido de verificacion para el celular cargado y devuelve su id; NO recibe ni devuelve ningun codigo
-- ni hash (el owner no elige lo que se guarda). Un pedido nuevo invalida el codigo anterior. Exige 60 s entre pedidos y un tope de
-- 5 pedidos por negocio por ventana de 24 h (reloj de la BASE; cada pedido cuesta un mensaje de WhatsApp). Devuelve un resultado
-- en vez de lanzar: sin_celular | ya_verificado | demasiado_pronto | limite_diario | ok. La web encola un job con ids solamente.
CREATE FUNCTION public.alertas_pedir_verificacion()
RETURNS TABLE (resultado text, pedido_id uuid, pedido_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $$
DECLARE
  v_negocio uuid := public.app_setting_uuid('app.negocio_id');
  v_ahora timestamptz := now();
  v_pedido uuid := gen_random_uuid();
  v_desde timestamptz;
  v_n integer;
  a public.alertas_negocio%ROWTYPE;
BEGIN
  IF v_negocio IS NULL OR NOT public.es_owner(v_negocio) THEN
    RAISE EXCEPTION 'only an owner of the active negocio verifies the celular'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO a FROM public.alertas_negocio n WHERE n.negocio_id = v_negocio FOR UPDATE;
  IF NOT FOUND OR a.celular_dueno IS NULL THEN
    RETURN QUERY SELECT 'sin_celular'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF a.celular_verificado_at IS NOT NULL THEN
    RETURN QUERY SELECT 'ya_verificado'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF a.codigo_pedido_at IS NOT NULL AND v_ahora < a.codigo_pedido_at + interval '60 seconds' THEN
    RETURN QUERY SELECT 'demasiado_pronto'::text, NULL::uuid, a.codigo_pedido_at;
    RETURN;
  END IF;
  IF a.codigo_pedidos_desde IS NULL OR v_ahora >= a.codigo_pedidos_desde + interval '24 hours' THEN
    v_desde := v_ahora;
    v_n := 1;
  ELSIF a.codigo_pedidos >= 5 THEN
    RETURN QUERY SELECT 'limite_diario'::text, NULL::uuid, a.codigo_pedidos_desde;
    RETURN;
  ELSE
    v_desde := a.codigo_pedidos_desde;
    v_n := a.codigo_pedidos + 1;
  END IF;
  UPDATE public.alertas_negocio n
     SET codigo_hash = NULL, codigo_expira_at = NULL, codigo_intentos = 0,
         codigo_pedido_at = v_ahora, codigo_pedido_id = v_pedido,
         codigo_pedidos = v_n, codigo_pedidos_desde = v_desde, actualizado_at = v_ahora
   WHERE n.negocio_id = v_negocio;
  RETURN QUERY SELECT 'ok'::text, v_pedido, v_ahora;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.alertas_pedir_verificacion() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.alertas_pedir_verificacion() TO turnia_app;
--> statement-breakpoint

-- GENERAR (worker; SOLO turnia_worker): guarda el HMAC-SHA256 hex del codigo de 6 digitos que el worker genero (CSPRNG) para el
-- pedido `p_pedido`, y fija el vencimiento a 10 minutos con el reloj de la base. La base nunca ve el codigo en claro ni el secreto
-- del HMAC. Una sola vez por pedido (`ya_generado`), y solo si el pedido sigue vigente: es el actual, el celular no cambio ni se
-- verifico, y tiene menos de 10 minutos. Resultado: ok | no_vigente | ya_generado.
CREATE FUNCTION public.alertas_generar_verificacion(p_negocio uuid, p_pedido uuid, p_celular text, p_hash text)
RETURNS TABLE (resultado text, expira_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $$
DECLARE
  v_ahora timestamptz := now();
  v_expira timestamptz := now() + interval '10 minutes';
  a public.alertas_negocio%ROWTYPE;
BEGIN
  IF p_negocio IS NULL OR p_pedido IS NULL OR p_celular IS NULL THEN
    RAISE EXCEPTION 'negocio, pedido and celular are required'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'alertas_codigo_check';
  END IF;
  IF p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'the verification code hash must be 64 lowercase hex characters'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'alertas_codigo_check';
  END IF;
  SELECT * INTO a FROM public.alertas_negocio n WHERE n.negocio_id = p_negocio FOR UPDATE;
  IF NOT FOUND
     OR a.codigo_pedido_id IS DISTINCT FROM p_pedido
     OR a.celular_dueno IS DISTINCT FROM p_celular
     OR a.celular_verificado_at IS NOT NULL
     OR a.codigo_pedido_at IS NULL
     OR v_ahora >= a.codigo_pedido_at + interval '10 minutes' THEN
    RETURN QUERY SELECT 'no_vigente'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF a.codigo_hash IS NOT NULL THEN
    RETURN QUERY SELECT 'ya_generado'::text, NULL::timestamptz;
    RETURN;
  END IF;
  UPDATE public.alertas_negocio n
     SET codigo_hash = p_hash, codigo_expira_at = v_expira, codigo_intentos = 0, actualizado_at = v_ahora
   WHERE n.negocio_id = p_negocio;
  RETURN QUERY SELECT 'ok'::text, v_expira;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.alertas_generar_verificacion(uuid, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.alertas_generar_verificacion(uuid, uuid, text, text) TO turnia_worker;
--> statement-breakpoint

-- CONFIRMAR (owner): recibe el HASH del codigo (la web lo calcula con el mismo secreto del servidor; el owner no lo conoce, asi que
-- con SQL propio no puede fabricar un hash valido). Solo owners. Bajo FOR UPDATE (los intentos en paralelo se serializan: no se pasa del tope), cada intento
-- se cuenta ANTES de comparar y el resultado se DEVUELVE (si lanzara, el rollback desharia el conteo). Maximo 5 intentos por
-- codigo; el reloj es el de la base. La comparacion es sin cortocircuito. Resultado: ok | sin_codigo | expirado |
-- intentos_agotados | incorrecto.
CREATE FUNCTION public.alertas_confirmar_verificacion(p_hash text)
RETURNS TABLE (resultado text, intentos_restantes integer)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $$
DECLARE
  v_negocio uuid := public.app_setting_uuid('app.negocio_id');
  v_ahora timestamptz := now();
  v_intentos integer;
  a public.alertas_negocio%ROWTYPE;
BEGIN
  IF v_negocio IS NULL OR NOT public.es_owner(v_negocio) THEN
    RAISE EXCEPTION 'only an owner of the active negocio verifies the celular'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO a FROM public.alertas_negocio n WHERE n.negocio_id = v_negocio FOR UPDATE;
  IF NOT FOUND OR a.codigo_hash IS NULL THEN
    RETURN QUERY SELECT 'sin_codigo'::text, 0;
    RETURN;
  END IF;
  IF v_ahora >= a.codigo_expira_at THEN
    RETURN QUERY SELECT 'expirado'::text, 0;
    RETURN;
  END IF;
  IF a.codigo_intentos >= 5 THEN
    RETURN QUERY SELECT 'intentos_agotados'::text, 0;
    RETURN;
  END IF;
  v_intentos := a.codigo_intentos + 1;
  IF public.comparar_constante(a.codigo_hash, p_hash) THEN
    UPDATE public.alertas_negocio n
       SET celular_verificado_at = v_ahora, codigo_hash = NULL, codigo_expira_at = NULL,
           codigo_intentos = 0, actualizado_at = v_ahora
     WHERE n.negocio_id = v_negocio;
    RETURN QUERY SELECT 'ok'::text, 5 - v_intentos;
    RETURN;
  END IF;
  UPDATE public.alertas_negocio n
     SET codigo_intentos = v_intentos, actualizado_at = v_ahora
   WHERE n.negocio_id = v_negocio;
  RETURN QUERY SELECT 'incorrecto'::text, 5 - v_intentos;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.alertas_confirmar_verificacion(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.alertas_confirmar_verificacion(text) TO turnia_app;
--> statement-breakpoint

-- notificacion_enviada: miembros leen (el panel puede mostrar lo enviado); SOLO el worker escribe, y solo inserta
-- (sin UPDATE ni DELETE: una vez registrada, la clave no se reabre).
GRANT SELECT ON notificacion_enviada TO turnia_app;
--> statement-breakpoint
CREATE POLICY notificacion_enviada_select ON notificacion_enviada FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
GRANT SELECT ON notificacion_enviada TO turnia_worker;
--> statement-breakpoint
GRANT INSERT (negocio_id, tipo, clave, enviado_at) ON notificacion_enviada TO turnia_worker;
--> statement-breakpoint
CREATE POLICY notificacion_enviada_worker_select ON notificacion_enviada FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY notificacion_enviada_worker_insert ON notificacion_enviada FOR INSERT TO turnia_worker WITH CHECK (true);
--> statement-breakpoint

-- confirmacion_turno: "Confirmo" del cliente al recordatorio. Miembros leen; el worker inserta (una vez por turno) y solo
-- sobre un turno `reservado` de ese negocio.
GRANT SELECT ON confirmacion_turno TO turnia_app;
--> statement-breakpoint
CREATE POLICY confirmacion_turno_select ON confirmacion_turno FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
GRANT SELECT ON confirmacion_turno TO turnia_worker;
--> statement-breakpoint
GRANT INSERT (turno_id, negocio_id, confirmado_at) ON confirmacion_turno TO turnia_worker;
--> statement-breakpoint
CREATE POLICY confirmacion_turno_worker_select ON confirmacion_turno FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY confirmacion_turno_worker_insert ON confirmacion_turno FOR INSERT TO turnia_worker WITH CHECK (true);
--> statement-breakpoint
CREATE FUNCTION public.confirmacion_turno_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.turno t
    WHERE t.id = NEW.turno_id AND t.negocio_id = NEW.negocio_id AND t.estado = 'reservado'
  ) THEN
    RAISE EXCEPTION 'turno %: only a reservado turno is confirmed', NEW.turno_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'confirmacion_turno_reservado';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER confirmacion_turno_validar
  BEFORE INSERT ON confirmacion_turno
  FOR EACH ROW EXECUTE FUNCTION public.confirmacion_turno_validar();
--> statement-breakpoint

-- Lo que los jobs de alertas y recordatorios leen ademas: zona horaria (hora local de cada negocio), nombre del profesional
-- y nombre del cliente del turno (resumen del dia). Siguen sin ver precio, telefono del turno ni nada mas.
GRANT SELECT (negocio_id, zona_horaria) ON config_turnos TO turnia_worker;
--> statement-breakpoint
CREATE POLICY config_turnos_worker_select ON config_turnos FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
GRANT SELECT (id, negocio_id, nombre) ON profesional TO turnia_worker;
--> statement-breakpoint
CREATE POLICY profesional_worker_select ON profesional FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
GRANT SELECT (cliente_nombre) ON turno TO turnia_worker;
