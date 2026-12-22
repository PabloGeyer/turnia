CREATE TABLE "cliente" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"telefono" text,
	"nombre" text,
	"creado_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ultimo_contacto_at" timestamp with time zone DEFAULT now() NOT NULL,
	"borrado_at" timestamp with time zone,
	CONSTRAINT "cliente_id_negocio_unique" UNIQUE("id","negocio_id"),
	CONSTRAINT "cliente_negocio_telefono_unique" UNIQUE("negocio_id","telefono"),
	CONSTRAINT "cliente_telefono_check" CHECK ("cliente"."telefono" IS NULL OR "cliente"."telefono" ~ '^[+][1-9][0-9]{7,14}$'),
	CONSTRAINT "cliente_nombre_check" CHECK (length("cliente"."nombre") BETWEEN 1 AND 100),
	CONSTRAINT "cliente_borrado_check" CHECK (("cliente"."borrado_at" IS NULL) = ("cliente"."telefono" IS NOT NULL)
        AND ("cliente"."borrado_at" IS NULL OR "cliente"."nombre" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "conversacion" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negocio_id" uuid NOT NULL,
	"cliente_id" uuid NOT NULL,
	"estado" text DEFAULT 'bot' NOT NULL,
	"derivada_at" timestamp with time zone,
	"derivada_motivo" text,
	"tomada_por" uuid,
	"ultimo_mensaje_cliente_at" timestamp with time zone,
	"creado_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversacion_id_negocio_unique" UNIQUE("id","negocio_id"),
	CONSTRAINT "conversacion_negocio_cliente_unique" UNIQUE("negocio_id","cliente_id"),
	CONSTRAINT "conversacion_estado_check" CHECK ("conversacion"."estado" IN ('bot', 'humano')),
	CONSTRAINT "conversacion_derivacion_check" CHECK (("conversacion"."estado" = 'bot' AND "conversacion"."derivada_at" IS NULL AND "conversacion"."derivada_motivo" IS NULL AND "conversacion"."tomada_por" IS NULL)
        OR ("conversacion"."estado" = 'humano' AND "conversacion"."derivada_at" IS NOT NULL AND "conversacion"."derivada_motivo" IS NOT NULL)),
	CONSTRAINT "conversacion_motivo_check" CHECK ("conversacion"."derivada_motivo" ~ '^[a-z0-9_]{1,100}$')
);
--> statement-breakpoint
CREATE TABLE "mensaje" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"orden" bigint GENERATED ALWAYS AS IDENTITY (sequence name "mensaje_orden_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"conversacion_id" uuid NOT NULL,
	"negocio_id" uuid NOT NULL,
	"direccion" text NOT NULL,
	"autor" text NOT NULL,
	"tipo" text NOT NULL,
	"contenido" text,
	"usuario_id" uuid,
	"wa_message_id" text,
	"estado_envio" text,
	"creado_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mensaje_negocio_wa_message_unique" UNIQUE("negocio_id","wa_message_id"),
	CONSTRAINT "mensaje_direccion_check" CHECK ("mensaje"."direccion" IN ('entrante', 'saliente')),
	CONSTRAINT "mensaje_autor_check" CHECK ("mensaje"."autor" IN ('cliente', 'bot', 'persona')),
	CONSTRAINT "mensaje_tipo_check" CHECK ("mensaje"."tipo" IN ('texto', 'audio', 'imagen', 'otro', 'plantilla', 'link_sena')),
	CONSTRAINT "mensaje_coherencia_check" CHECK (("mensaje"."direccion" = 'entrante') = ("mensaje"."autor" = 'cliente')
        AND ("mensaje"."tipo" NOT IN ('audio', 'imagen', 'otro') OR "mensaje"."direccion" = 'entrante')
        AND ("mensaje"."tipo" NOT IN ('plantilla', 'link_sena') OR "mensaje"."direccion" = 'saliente')
        AND ("mensaje"."autor" = 'persona' OR "mensaje"."usuario_id" IS NULL)),
	CONSTRAINT "mensaje_contenido_check" CHECK (length("mensaje"."contenido") BETWEEN 1 AND 4096),
	CONSTRAINT "mensaje_wa_message_id_check" CHECK (length("mensaje"."wa_message_id") BETWEEN 1 AND 256
        AND ("mensaje"."direccion" <> 'entrante' OR "mensaje"."wa_message_id" IS NOT NULL)),
	CONSTRAINT "mensaje_estado_envio_check" CHECK (("mensaje"."direccion" = 'entrante') = ("mensaje"."estado_envio" IS NULL)
        AND ("mensaje"."estado_envio" IS NULL OR "mensaje"."estado_envio" IN ('pendiente', 'enviado', 'entregado', 'leido', 'fallido', 'cancelado')))
);
--> statement-breakpoint
CREATE TABLE "wa_cuenta" (
	"negocio_id" uuid PRIMARY KEY NOT NULL,
	"phone_number_id" text NOT NULL,
	"waba_id" text NOT NULL,
	"display_phone" text NOT NULL,
	"access_token_cifrado" text NOT NULL,
	"conectado_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wa_cuenta_phone_number_id_unique" UNIQUE("phone_number_id"),
	CONSTRAINT "wa_cuenta_phone_number_id_check" CHECK ("wa_cuenta"."phone_number_id" ~ '^[0-9]{1,32}$'),
	CONSTRAINT "wa_cuenta_waba_id_check" CHECK ("wa_cuenta"."waba_id" ~ '^[0-9]{1,32}$'),
	CONSTRAINT "wa_cuenta_display_phone_check" CHECK (length("wa_cuenta"."display_phone") BETWEEN 1 AND 32),
	CONSTRAINT "wa_cuenta_token_check" CHECK (length("wa_cuenta"."access_token_cifrado") BETWEEN 1 AND 4096)
);
--> statement-breakpoint
ALTER TABLE "turno" ADD COLUMN "cliente_id" uuid;--> statement-breakpoint
ALTER TABLE "cliente" ADD CONSTRAINT "cliente_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversacion" ADD CONSTRAINT "conversacion_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversacion" ADD CONSTRAINT "conversacion_cliente_fk" FOREIGN KEY ("cliente_id","negocio_id") REFERENCES "public"."cliente"("id","negocio_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mensaje" ADD CONSTRAINT "mensaje_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mensaje" ADD CONSTRAINT "mensaje_conversacion_fk" FOREIGN KEY ("conversacion_id","negocio_id") REFERENCES "public"."conversacion"("id","negocio_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wa_cuenta" ADD CONSTRAINT "wa_cuenta_negocio_id_negocio_id_fk" FOREIGN KEY ("negocio_id") REFERENCES "public"."negocio"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cliente_negocio_contacto_idx" ON "cliente" USING btree ("negocio_id","ultimo_contacto_at");--> statement-breakpoint
CREATE INDEX "conversacion_negocio_estado_idx" ON "conversacion" USING btree ("negocio_id","estado");--> statement-breakpoint
CREATE INDEX "mensaje_conversacion_orden_idx" ON "mensaje" USING btree ("conversacion_id","orden");--> statement-breakpoint
ALTER TABLE "turno" ADD CONSTRAINT "turno_cliente_fk" FOREIGN KEY ("cliente_id","negocio_id") REFERENCES "public"."cliente"("id","negocio_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "turno_cliente_idx" ON "turno" USING btree ("cliente_id");
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 0014 (Fase 5 · T2): clientes, conversaciones, mensajes y cuenta de WhatsApp.
-- Arriba, lo que genera drizzle-kit desde src/schema.ts. Abajo, a mano: FKs con
-- SET NULL (columna), guards (triggers), RLS, grants por columna y la funcion de
-- estado de WhatsApp. Una migracion publicada es inmutable: lo que falte va en una nueva.
-- Trigger hygiene (igual que 0010/0012): SECURITY INVOKER, search_path = pg_catalog,
-- public, pg_temp (pg_temp al final), todas las tablas calificadas con public.
-- ---------------------------------------------------------------------------

-- Quien toma una conversacion / escribe como persona debe ser miembro del MISMO negocio;
-- si deja de serlo la referencia pasa a NULL (la conversacion y el mensaje se conservan).
ALTER TABLE conversacion
  ADD CONSTRAINT conversacion_tomada_por_fk
  FOREIGN KEY (tomada_por, negocio_id) REFERENCES membresia (usuario_id, negocio_id)
  ON DELETE SET NULL (tomada_por);
--> statement-breakpoint
ALTER TABLE mensaje
  ADD CONSTRAINT mensaje_usuario_fk
  FOREIGN KEY (usuario_id, negocio_id) REFERENCES membresia (usuario_id, negocio_id)
  ON DELETE SET NULL (usuario_id);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- turno_validar(): la de la 0012 + cliente_id.
--   INSERT: no se reserva a nombre de un cliente borrado (turno_cliente_borrado).
--   UPDATE: cliente_id es inmutable; cliente_nombre/cliente_telefono solo cambian para
--   ANONIMIZAR: a las marcas fijas ('Cliente eliminado' / 'eliminado') y solo si el cliente
--   del turno ya esta borrado (borrarCliente: primero marca el cliente, despues los turnos).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION turno_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  s public.servicio%ROWTYPE;
  p_activo boolean;
  v_anonimiza boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.cliente_nombre IS DISTINCT FROM OLD.cliente_nombre
       OR NEW.cliente_telefono IS DISTINCT FROM OLD.cliente_telefono THEN
      v_anonimiza := OLD.cliente_id IS NOT NULL
        AND NEW.cliente_nombre = 'Cliente eliminado'
        AND NEW.cliente_telefono = 'eliminado'
        AND EXISTS (
          SELECT 1 FROM public.cliente c
          WHERE c.id = OLD.cliente_id AND c.negocio_id = OLD.negocio_id AND c.borrado_at IS NOT NULL
        );
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.negocio_id IS DISTINCT FROM OLD.negocio_id
       OR NEW.profesional_id IS DISTINCT FROM OLD.profesional_id
       OR NEW.servicio_id IS DISTINCT FROM OLD.servicio_id
       OR NEW.cliente_id IS DISTINCT FROM OLD.cliente_id
       OR (NOT v_anonimiza AND (NEW.cliente_nombre IS DISTINCT FROM OLD.cliente_nombre
                                OR NEW.cliente_telefono IS DISTINCT FROM OLD.cliente_telefono))
       OR NEW.inicio IS DISTINCT FROM OLD.inicio
       OR NEW.fin IS DISTINCT FROM OLD.fin
       OR NEW.ocupado_hasta IS DISTINCT FROM OLD.ocupado_hasta
       OR NEW.precio IS DISTINCT FROM OLD.precio
       OR NEW.sena_monto IS DISTINCT FROM OLD.sena_monto
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR (NEW.vence_at IS DISTINCT FROM OLD.vence_at
           AND NOT (OLD.estado = 'pendiente_sena' AND NEW.estado <> 'pendiente_sena')) THEN
      RAISE EXCEPTION 'turno %: only estado and cancelado_at can change', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_inmutable';
    END IF;
    IF NEW.estado IS DISTINCT FROM OLD.estado THEN
      IF OLD.estado = 'pendiente_sena' THEN
        IF NEW.estado NOT IN ('reservado', 'cancelado') THEN
          RAISE EXCEPTION 'turno %: pendiente_sena only goes to reservado or cancelado', OLD.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
        END IF;
        IF NEW.estado = 'reservado' AND NOT EXISTS (
          SELECT 1 FROM public.pago
          WHERE turno_id = OLD.id AND negocio_id = OLD.negocio_id AND estado = 'aprobado'
        ) THEN
          RAISE EXCEPTION 'turno %: reservado from pendiente_sena requires an approved pago', OLD.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
        END IF;
      ELSIF OLD.estado <> 'reservado' THEN
        RAISE EXCEPTION 'turno %: % is final', OLD.id, OLD.estado
          USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
      ELSIF NEW.estado = 'pendiente_sena' THEN
        RAISE EXCEPTION 'turno %: reservado cannot go back to pendiente_sena', OLD.id
          USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
      END IF;
    ELSIF NEW.cancelado_at IS DISTINCT FROM OLD.cancelado_at THEN
      RAISE EXCEPTION 'turno %: cancelado_at changes only when cancelling', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
    END IF;
    IF (NEW.estado = 'cancelado') <> (NEW.cancelado_at IS NOT NULL) THEN
      RAISE EXCEPTION 'turno %: cancelado_at must be set exactly when estado is cancelado', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_estado_transicion';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.cliente_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.cliente c
    WHERE c.id = NEW.cliente_id AND c.negocio_id = NEW.negocio_id AND c.borrado_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'cliente % was deleted: no new turno for it', NEW.cliente_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_cliente_borrado';
  END IF;

  SELECT * INTO s FROM public.servicio
    WHERE id = NEW.servicio_id AND negocio_id = NEW.negocio_id;
  IF NOT FOUND OR NOT s.activo THEN
    RAISE EXCEPTION 'servicio % is inactive or does not exist', NEW.servicio_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_servicio_activo';
  END IF;

  SELECT activo INTO p_activo FROM public.profesional
    WHERE id = NEW.profesional_id AND negocio_id = NEW.negocio_id;
  IF NOT FOUND OR NOT p_activo THEN
    RAISE EXCEPTION 'profesional % is inactive or does not exist', NEW.profesional_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_profesional_activo';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profesional_servicio
    WHERE profesional_id = NEW.profesional_id
      AND servicio_id = NEW.servicio_id
      AND negocio_id = NEW.negocio_id
  ) THEN
    RAISE EXCEPTION 'profesional % does not perform servicio %', NEW.profesional_id, NEW.servicio_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_profesional_servicio';
  END IF;

  IF NEW.fin <> NEW.inicio + make_interval(mins => s.duracion_min) THEN
    RAISE EXCEPTION 'fin must be inicio + % minutes (servicio duration)', s.duracion_min
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_duracion_servicio';
  END IF;

  IF NEW.ocupado_hasta <> NEW.fin + make_interval(mins => s.margen_min) THEN
    RAISE EXCEPTION 'ocupado_hasta must be fin + % minutes (servicio margin)', s.margen_min
      USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_margen_servicio';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- cliente_validar(): id, negocio y creado_at inmutables; el telefono solo cambia a NULL (con
-- borrado_at, lo exige cliente_borrado_check); un cliente borrado es final.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.cliente_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.negocio_id IS DISTINCT FROM OLD.negocio_id
     OR NEW.creado_at IS DISTINCT FROM OLD.creado_at
     OR (NEW.telefono IS DISTINCT FROM OLD.telefono AND NEW.telefono IS NOT NULL)
     OR (OLD.borrado_at IS NOT NULL AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'cliente %: immutable column changed (a borrado cliente is final)', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'cliente_inmutable';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER cliente_validar
  BEFORE UPDATE ON cliente
  FOR EACH ROW
  EXECUTE FUNCTION public.cliente_validar();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- conversacion_validar():
--   INSERT: nace en 'bot'.
--   UPDATE: id, negocio, cliente y creado_at inmutables; la ventana de 24 h nunca retrocede;
--   'humano' -> 'bot' (devolver) solo lo hace una PERSONA (miembro de turnia_app): el bot (worker)
--   no puede devolverse el control; tomar una conversacion que ya tiene otro dueño se rechaza.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.conversacion_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.estado <> 'bot' THEN
      RAISE EXCEPTION 'conversacion must start in bot'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'conversacion_estado_inicial';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.negocio_id IS DISTINCT FROM OLD.negocio_id
     OR NEW.cliente_id IS DISTINCT FROM OLD.cliente_id
     OR NEW.creado_at IS DISTINCT FROM OLD.creado_at THEN
    RAISE EXCEPTION 'conversacion %: immutable column changed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'conversacion_inmutable';
  END IF;
  IF OLD.ultimo_mensaje_cliente_at IS NOT NULL
     AND (NEW.ultimo_mensaje_cliente_at IS NULL OR NEW.ultimo_mensaje_cliente_at < OLD.ultimo_mensaje_cliente_at) THEN
    RAISE EXCEPTION 'conversacion %: ultimo_mensaje_cliente_at never moves back', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'conversacion_ventana';
  END IF;
  IF OLD.estado = 'humano' AND NEW.estado = 'bot'
     AND NOT pg_has_role(current_user, 'turnia_app', 'USAGE') THEN
    RAISE EXCEPTION 'conversacion %: only a person returns a conversation to the bot', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'conversacion_devolver_solo_persona';
  END IF;
  IF OLD.tomada_por IS NOT NULL AND NEW.tomada_por IS NOT NULL
     AND NEW.tomada_por IS DISTINCT FROM OLD.tomada_por THEN
    RAISE EXCEPTION 'conversacion %: already taken by another person', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'conversacion_ya_tomada';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER conversacion_validar
  BEFORE INSERT OR UPDATE ON conversacion
  FOR EACH ROW
  EXECUTE FUNCTION public.conversacion_validar();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- mensaje_validar(): el guard de la carrera bot <-> humano y la inmutabilidad.
--   INSERT saliente: nace 'pendiente'. Si lo escribe el bot o una persona, la fila de la
--   conversacion se toma FOR SHARE (espera a cualquier derivar/tomar/devolver en curso, que la
--   toman FOR UPDATE) y se verifica el estado: el bot solo escribe con la conversacion en 'bot',
--   la persona solo en 'humano', nadie escribe a un cliente borrado. Asi, derivar/tomar y una
--   respuesta del bot no pueden "ganar los dos": o la respuesta se registro antes (y el
--   cambio de estado espero a su commit) o el cambio ya hizo commit y la respuesta se rechaza.
--   UPDATE: solo cambian contenido (NULL -> texto para transcribir un audio; texto -> NULL
--   unicamente al borrar al cliente), wa_message_id (una vez; o su hash al borrar al cliente) y
--   estado_envio ('cancelado' es final y no se vuelve a 'pendiente').
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.mensaje_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v record;
  v_borrado boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.direccion = 'saliente' THEN
      IF NEW.estado_envio IS DISTINCT FROM 'pendiente' THEN
        RAISE EXCEPTION 'mensaje saliente must start pendiente'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_estado_inicial';
      END IF;
      IF NEW.autor IN ('bot', 'persona') THEN
        SELECT cv.estado, c.borrado_at INTO v
        FROM public.conversacion cv
        JOIN public.cliente c ON c.id = cv.cliente_id AND c.negocio_id = cv.negocio_id
        WHERE cv.id = NEW.conversacion_id AND cv.negocio_id = NEW.negocio_id
        FOR SHARE OF cv;
        -- Not found (or not visible): the FK / the RLS policy reject it.
        IF FOUND THEN
          IF v.borrado_at IS NOT NULL THEN
            RAISE EXCEPTION 'cliente was deleted: no more messages'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_cliente_borrado';
          END IF;
          IF NEW.autor = 'bot' AND v.estado <> 'bot' THEN
            RAISE EXCEPTION 'the bot is paused in this conversation'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_bot_pausado';
          END IF;
          IF NEW.autor = 'persona' AND v.estado <> 'humano' THEN
            RAISE EXCEPTION 'a person writes only while the conversation is humano'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_persona_requiere_humano';
          END IF;
        END IF;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.orden IS DISTINCT FROM OLD.orden
     OR NEW.conversacion_id IS DISTINCT FROM OLD.conversacion_id
     OR NEW.negocio_id IS DISTINCT FROM OLD.negocio_id
     OR NEW.direccion IS DISTINCT FROM OLD.direccion
     OR NEW.autor IS DISTINCT FROM OLD.autor
     OR NEW.tipo IS DISTINCT FROM OLD.tipo
     OR NEW.usuario_id IS DISTINCT FROM OLD.usuario_id
     OR NEW.creado_at IS DISTINCT FROM OLD.creado_at THEN
    RAISE EXCEPTION 'mensaje %: immutable column changed', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_inmutable';
  END IF;

  IF NEW.contenido IS DISTINCT FROM OLD.contenido
     OR NEW.wa_message_id IS DISTINCT FROM OLD.wa_message_id THEN
    SELECT EXISTS (
      SELECT 1 FROM public.conversacion cv
      JOIN public.cliente c ON c.id = cv.cliente_id AND c.negocio_id = cv.negocio_id
      WHERE cv.id = OLD.conversacion_id AND cv.negocio_id = OLD.negocio_id AND c.borrado_at IS NOT NULL
    ) INTO v_borrado;
    IF NEW.contenido IS DISTINCT FROM OLD.contenido AND NOT (
         (v_borrado AND NEW.contenido IS NULL)
      OR (NOT v_borrado AND OLD.contenido IS NULL AND NEW.contenido IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'mensaje %: contenido changes only to fill a transcription or to erase a deleted cliente', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_inmutable';
    END IF;
    IF NEW.wa_message_id IS DISTINCT FROM OLD.wa_message_id AND NOT (
         (NOT v_borrado AND OLD.wa_message_id IS NULL)
      OR (v_borrado AND NEW.wa_message_id ~ '^sha256:[0-9a-f]{64}$')
    ) THEN
      RAISE EXCEPTION 'mensaje %: wa_message_id is set once (or hashed when the cliente is deleted)', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_inmutable';
    END IF;
  END IF;

  IF NEW.estado_envio IS DISTINCT FROM OLD.estado_envio
     AND (OLD.estado_envio = 'cancelado' OR NEW.estado_envio = 'pendiente') THEN
    RAISE EXCEPTION 'mensaje %: invalid estado_envio change % -> %', OLD.id, OLD.estado_envio, NEW.estado_envio
      USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_estado_envio';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER mensaje_validar
  BEFORE INSERT OR UPDATE ON mensaje
  FOR EACH ROW
  EXECUTE FUNCTION public.mensaje_validar();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- RLS (ENABLE + FORCE) y grants por columna.
-- ---------------------------------------------------------------------------
ALTER TABLE cliente ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE cliente FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE conversacion ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE conversacion FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mensaje ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mensaje FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE wa_cuenta ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE wa_cuenta FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- cliente --------------------------------------------------------------------
-- Miembros: leen, crean y renombran los de SU negocio. Borrar (anonimizar) es solo del owner:
-- el WITH CHECK del UPDATE exige es_owner cuando borrado_at deja de ser NULL. Sin DELETE.
GRANT SELECT ON cliente TO turnia_app;
--> statement-breakpoint
GRANT INSERT (negocio_id, telefono, nombre, creado_at, ultimo_contacto_at) ON cliente TO turnia_app;
--> statement-breakpoint
GRANT UPDATE (nombre, telefono, borrado_at) ON cliente TO turnia_app;
--> statement-breakpoint
CREATE POLICY cliente_select ON cliente FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY cliente_insert ON cliente FOR INSERT TO turnia_app
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY cliente_update ON cliente FOR UPDATE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id) AND borrado_at IS NULL)
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id)
              AND (borrado_at IS NULL OR es_owner(negocio_id)));
--> statement-breakpoint
-- Worker (webhooks, sin tenant): reconoce o crea al cliente por su numero; completa el nombre y el ultimo
-- contacto. No cambia telefono ni borra (borrar es una decision del owner).
GRANT SELECT ON cliente TO turnia_worker;
--> statement-breakpoint
GRANT INSERT (negocio_id, telefono, nombre, creado_at, ultimo_contacto_at) ON cliente TO turnia_worker;
--> statement-breakpoint
GRANT UPDATE (nombre, ultimo_contacto_at) ON cliente TO turnia_worker;
--> statement-breakpoint
CREATE POLICY cliente_worker_select ON cliente FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY cliente_worker_insert ON cliente FOR INSERT TO turnia_worker WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY cliente_worker_update ON cliente FOR UPDATE TO turnia_worker
  USING (borrado_at IS NULL) WITH CHECK (borrado_at IS NULL);
--> statement-breakpoint

-- conversacion -----------------------------------------------------------------
-- Miembros: leen y cambian el estado (tomar / devolver; tomada_por solo uno mismo). Las crea el worker.
GRANT SELECT ON conversacion TO turnia_app;
--> statement-breakpoint
GRANT UPDATE (estado, derivada_at, derivada_motivo, tomada_por) ON conversacion TO turnia_app;
--> statement-breakpoint
CREATE POLICY conversacion_select ON conversacion FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY conversacion_update ON conversacion FOR UPDATE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id)
              AND (tomada_por IS NULL OR tomada_por = app_setting_uuid('app.usuario_id')));
--> statement-breakpoint
-- Worker: crea la conversacion, mueve la ventana de 24 h y deriva ('bot' -> 'humano'; el trigger le
-- prohibe volver a 'bot'). No asigna dueño (tomada_por).
GRANT SELECT ON conversacion TO turnia_worker;
--> statement-breakpoint
GRANT INSERT (negocio_id, cliente_id, creado_at, ultimo_mensaje_cliente_at) ON conversacion TO turnia_worker;
--> statement-breakpoint
GRANT UPDATE (estado, derivada_at, derivada_motivo, ultimo_mensaje_cliente_at) ON conversacion TO turnia_worker;
--> statement-breakpoint
CREATE POLICY conversacion_worker_select ON conversacion FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY conversacion_worker_insert ON conversacion FOR INSERT TO turnia_worker WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY conversacion_worker_update ON conversacion FOR UPDATE TO turnia_worker
  USING (true) WITH CHECK (true);
--> statement-breakpoint

-- mensaje ----------------------------------------------------------------------
-- Miembros: leen; escriben SOLO como persona (saliente), como ellos mismos y con la conversacion en
-- 'humano' (ademas del guard del trigger, que toma el lock). Solo el owner puede borrar el contenido
-- (al borrar un cliente; el trigger lo limita a ese caso). Sin DELETE.
GRANT SELECT ON mensaje TO turnia_app;
--> statement-breakpoint
GRANT INSERT (conversacion_id, negocio_id, direccion, autor, tipo, contenido, usuario_id, estado_envio, creado_at)
  ON mensaje TO turnia_app;
--> statement-breakpoint
GRANT UPDATE (contenido, wa_message_id) ON mensaje TO turnia_app;
--> statement-breakpoint
CREATE POLICY mensaje_select ON mensaje FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id));
--> statement-breakpoint
CREATE POLICY mensaje_insert ON mensaje FOR INSERT TO turnia_app
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_miembro(negocio_id)
              AND direccion = 'saliente' AND autor = 'persona' AND estado_envio = 'pendiente'
              AND usuario_id = app_setting_uuid('app.usuario_id')
              AND EXISTS (
                SELECT 1 FROM conversacion cv
                WHERE cv.id = mensaje.conversacion_id AND cv.negocio_id = mensaje.negocio_id AND cv.estado = 'humano'
              ));
--> statement-breakpoint
CREATE POLICY mensaje_update ON mensaje FOR UPDATE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id) AND contenido IS NULL);
--> statement-breakpoint
-- Worker: inserta los entrantes (autor cliente) y las respuestas del bot, completa transcripciones, el id de
-- WhatsApp y el estado de envio. Nunca escribe como persona.
GRANT SELECT ON mensaje TO turnia_worker;
--> statement-breakpoint
GRANT INSERT (conversacion_id, negocio_id, direccion, autor, tipo, contenido, wa_message_id, estado_envio, creado_at)
  ON mensaje TO turnia_worker;
--> statement-breakpoint
GRANT UPDATE (contenido, wa_message_id, estado_envio) ON mensaje TO turnia_worker;
--> statement-breakpoint
CREATE POLICY mensaje_worker_select ON mensaje FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint
CREATE POLICY mensaje_worker_insert ON mensaje FOR INSERT TO turnia_worker
  WITH CHECK (autor IN ('cliente', 'bot'));
--> statement-breakpoint
CREATE POLICY mensaje_worker_update ON mensaje FOR UPDATE TO turnia_worker
  USING (true) WITH CHECK (true);
--> statement-breakpoint

-- wa_cuenta --------------------------------------------------------------------
-- Como mp_cuenta: SOLO los owners del negocio activo (el staff no tiene politica, ni de lectura) y el worker
-- (lee el token cifrado para enviar y el phone_number_id para rutear el webhook).
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_cuenta TO turnia_app;
--> statement-breakpoint
CREATE POLICY wa_cuenta_select ON wa_cuenta FOR SELECT TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY wa_cuenta_insert ON wa_cuenta FOR INSERT TO turnia_app
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY wa_cuenta_update ON wa_cuenta FOR UPDATE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id))
  WITH CHECK (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
CREATE POLICY wa_cuenta_delete ON wa_cuenta FOR DELETE TO turnia_app
  USING (negocio_id = app_setting_uuid('app.negocio_id') AND es_owner(negocio_id));
--> statement-breakpoint
GRANT SELECT (negocio_id, phone_number_id, waba_id, access_token_cifrado) ON wa_cuenta TO turnia_worker;
--> statement-breakpoint
CREATE POLICY wa_cuenta_worker_select ON wa_cuenta FOR SELECT TO turnia_worker USING (true);
--> statement-breakpoint

-- Estado de la conexion de WhatsApp para cualquier miembro (sin token): como mp_conexion_estado().
CREATE FUNCTION public.wa_conexion_estado()
RETURNS TABLE (conectado boolean, conectado_at timestamptz, display_phone text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $$
BEGIN
  RETURN QUERY
  SELECT (c.negocio_id IS NOT NULL), c.conectado_at, c.display_phone
  FROM (SELECT 1) AS uno
  LEFT JOIN public.wa_cuenta AS c
    ON c.negocio_id = public.app_setting_uuid('app.negocio_id')
   AND public.es_miembro(c.negocio_id);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.wa_conexion_estado() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.wa_conexion_estado() TO turnia_app;
--> statement-breakpoint

-- turno.cliente_id: el worker lo lee para saber que turnos tiene un cliente (un uuid, sin datos personales;
-- sigue sin ver cliente_nombre ni cliente_telefono).
GRANT SELECT (cliente_id) ON turno TO turnia_worker;
