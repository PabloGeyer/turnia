ALTER TABLE "turno" ADD COLUMN "cancelado_por" text;--> statement-breakpoint
ALTER TABLE "turno" ADD COLUMN "cancelado_estado_previo" text;--> statement-breakpoint
ALTER TABLE "turno" ADD CONSTRAINT "turno_cancelado_por_check" CHECK (("turno"."cancelado_por" IS NULL) = ("turno"."cancelado_estado_previo" IS NULL)
        AND ("turno"."cancelado_por" IS NULL OR ("turno"."cancelado_por" IN ('cliente', 'negocio', 'reprogramacion')
          AND "turno"."cancelado_estado_previo" IN ('reservado', 'pendiente_sena'))));--> statement-breakpoint

-- Fase 6 · T4 (worker de alertas y recordatorios).
-- El worker lee lo que necesita para avisarle al dueño de un turno cancelado y para decidir el recordatorio: quién canceló y desde qué
-- estado (columnas nuevas, escritas solo por cancelarTurno/reprogramarTurno como turnia_app: el UPDATE de turnia_app es a nivel de
-- tabla), y cuándo se reservó (created_at). Nada de datos personales nuevos (el precio y el teléfono siguen vedados al worker).
GRANT SELECT (created_at, cancelado_por, cancelado_estado_previo) ON turno TO turnia_worker;
--> statement-breakpoint

-- Los avisos del sistema de la Fase 6: el recordatorio del dia anterior (clave `recordatorio-<turnoId>`) y la respuesta a sus
-- botones Confirmo / Cancelar (clave `recordatorio-resp-<mensajeId>`) tambien salen aunque una persona tenga la conversacion;
-- siguen sujetos a la ventana de 24 h (plantilla fuera de ella) y al cliente borrado. Mismo cuerpo que la 0018 salvo la clave.
CREATE OR REPLACE FUNCTION public.mensaje_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v record;
  v_borrado boolean;
  v_transcurrido interval;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.direccion = 'saliente' THEN
      IF NEW.estado_envio IS DISTINCT FROM 'pendiente' THEN
        RAISE EXCEPTION 'mensaje saliente must start pendiente'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_estado_inicial';
      END IF;
      -- Un aviso del 'sistema' sale aunque una persona tenga la conversacion: por eso solo puede ser uno de los avisos
      -- que existen (link de la sena, confirmacion del pago y, desde la 0020, el recordatorio del dia anterior y la respuesta a
      -- sus botones), identificados por su clave de idempotencia. Cualquier otro
      -- texto 'del sistema' (clave ausente o distinta) se rechaza: no es una via para saltear la pausa del bot.
      IF NEW.autor = 'sistema' AND (
           NEW.clave_envio IS NULL
           OR NEW.clave_envio !~ '^(link|confirmacion|recordatorio|recordatorio-resp)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         ) THEN
        RAISE EXCEPTION 'sistema messages are only the sena link, the payment confirmation and the reminder flow'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_sistema_clave';
      END IF;
      IF NEW.autor IN ('bot', 'persona', 'sistema') THEN
        SELECT cv.estado, cv.ultimo_mensaje_cliente_at, c.borrado_at INTO v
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
          -- El bot calla mientras una persona tiene la conversacion; los avisos del 'sistema' (link de la sena,
          -- confirmacion del pago) no son chat: salen igual, con la misma ventana de 24 h y sin cliente borrado.
          IF NEW.autor = 'bot' AND v.estado <> 'bot' THEN
            RAISE EXCEPTION 'the bot is paused in this conversation'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_bot_pausado';
          END IF;
          IF NEW.autor = 'persona' AND v.estado <> 'humano' THEN
            RAISE EXCEPTION 'a person writes only while the conversation is humano'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_persona_requiere_humano';
          END IF;
          -- Ventana de 24 h (S1): texto libre y link de seña solo dentro de las 24 h del último mensaje
          -- del cliente, con la misma tolerancia de reloj de 5 min que `ventanaAbierta` de @turnia/core
          -- (-5 min <= transcurrido < 24 h). Las plantillas aprobadas pasan siempre. La hora de
          -- referencia es creado_at (el reloj lo inyecta quien escribe; por defecto, now()): protege de
          -- olvidos y bugs del worker o del panel, no de un worker que mienta sobre la hora.
          IF NEW.tipo IN ('texto', 'link_sena') THEN
            v_transcurrido := NEW.creado_at - v.ultimo_mensaje_cliente_at;
            IF v.ultimo_mensaje_cliente_at IS NULL
               OR v_transcurrido < interval '-5 minutes'
               OR v_transcurrido >= interval '24 hours' THEN
              RAISE EXCEPTION 'free text is only allowed within 24 h of the last client message'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'mensaje_fuera_de_ventana';
            END IF;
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

-- `cancelado_por` y `cancelado_estado_previo` dicen quién canceló y desde qué estado: solo pueden fijarse en el mismo UPDATE que pasa
-- el turno a 'cancelado' (con `cancelado_estado_previo` igual al estado que tenia) y son inmutables despues (tampoco se
-- agregan a un cancelado anterior a la fase ni se borran). Un INSERT solo puede traerlas si ya nace cancelado. Aplica a todos
-- los roles: el CHECK `turno_cancelado_por_check` solo mira la forma, no el momento.
CREATE FUNCTION public.turno_cancelado_por_validar()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.cancelado_por IS NOT NULL AND NEW.estado IS DISTINCT FROM 'cancelado' THEN
      RAISE EXCEPTION 'turno %: cancelado_por only belongs to a cancelled turno', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_cancelado_por_inmutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.cancelado_por IS DISTINCT FROM OLD.cancelado_por
     OR NEW.cancelado_estado_previo IS DISTINCT FROM OLD.cancelado_estado_previo THEN
    IF NOT (
      OLD.estado IS DISTINCT FROM 'cancelado'
      AND NEW.estado = 'cancelado'
      AND OLD.cancelado_por IS NULL
      AND OLD.cancelado_estado_previo IS NULL
      AND NEW.cancelado_estado_previo IS NOT DISTINCT FROM OLD.estado::text
    ) THEN
      RAISE EXCEPTION 'turno %: cancelado_por is set only when cancelling and never changes afterwards', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'turno_cancelado_por_inmutable';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER turno_cancelado_por_validar
  BEFORE INSERT OR UPDATE ON public.turno
  FOR EACH ROW EXECUTE FUNCTION public.turno_cancelado_por_validar();
