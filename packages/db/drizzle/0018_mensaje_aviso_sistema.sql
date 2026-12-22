ALTER TABLE "mensaje" DROP CONSTRAINT "mensaje_autor_check";--> statement-breakpoint
ALTER TABLE "mensaje" ADD CONSTRAINT "mensaje_autor_check" CHECK ("mensaje"."autor" IN ('cliente', 'bot', 'persona', 'sistema'));

--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- 0018 (Fase 5 · T5): avisos del sistema. El link de la sena y la confirmacion del pago son AVISOS, no chat: salen aunque una
-- persona tenga la conversacion. Nuevo autor 'sistema' (solo el worker lo escribe): mensaje_validar() le aplica el guard de cliente
-- borrado y la ventana de 24 h (plantillas fuera de ella) pero NO la pausa del bot; el autor 'bot' sigue bloqueado en 'humano'.
-- ---------------------------------------------------------------------------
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
      -- Un aviso del 'sistema' sale aunque una persona tenga la conversacion: por eso solo puede ser uno de los dos avisos
      -- que existen (link de la sena o confirmacion del pago), identificados por su clave de idempotencia. Cualquier otro
      -- texto 'del sistema' (clave ausente o distinta) se rechaza: no es una via para saltear la pausa del bot.
      IF NEW.autor = 'sistema' AND (
           NEW.clave_envio IS NULL
           OR NEW.clave_envio !~ '^(link|confirmacion)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         ) THEN
        RAISE EXCEPTION 'sistema messages are only the sena link and the payment confirmation'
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
DROP POLICY mensaje_worker_insert ON mensaje;
--> statement-breakpoint
CREATE POLICY mensaje_worker_insert ON mensaje FOR INSERT TO turnia_worker
  WITH CHECK (autor IN ('cliente', 'bot', 'sistema'));
