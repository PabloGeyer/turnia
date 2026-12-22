ALTER TABLE "config_turnos" ADD COLUMN "info" jsonb;--> statement-breakpoint
ALTER TABLE "config_turnos" ADD CONSTRAINT "config_turnos_info_check" CHECK ("config_turnos"."info" IS NULL OR (jsonb_typeof("config_turnos"."info") = 'object' AND octet_length("config_turnos"."info"::text) <= 65536));--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 0015 (Fase 5, integracion T1/T2): arriba, lo que genera drizzle-kit (config_turnos.info jsonb + CHECK de
-- forma/tamano; la forma exacta la valida el esquema de @turnia/core en la app). Abajo, a mano: el usuario de
-- servicio "Bot" de cada negocio. Trigger hygiene como 0010/0014: search_path = pg_catalog, public, pg_temp.
--
-- Identidad del bot: el motor (reservarConSena, cancelarTurno, ...) corre como turnia_app bajo withTenant y exige
-- un usuarioId miembro. Cada negocio tiene un usuario "Bot" (email bot+<negocio>@turnia.invalid, dominio que
-- nunca recibe correo) con membresia 'staff'. No tiene fila en account: Better Auth no tiene con que
-- autenticarlo (ni password ni sesion). Lo crea SOLO asegurar_usuario_bot(negocio) (SECURITY DEFINER, ejecutable
-- unicamente por turnia_worker): no recibe email ni rol, asi que el worker no puede crear usuarios ni membresias
-- arbitrarias, ni owners, ni al Bot en otro negocio. Dos triggers lo blindan tambien contra el resto de los roles.
-- ---------------------------------------------------------------------------

-- Emails reservados al Bot: solo la funcion (que corre como dueño) puede crearlos o cambiarlos; los roles de la
-- app (turnia_auth: registro/Better Auth, turnia_app, turnia_worker) no. El superusuario/dueño de la migracion no
-- es miembro de esos roles, asi que las migraciones y el mantenimiento siguen siendo posibles.
CREATE FUNCTION public.usuario_email_reservado()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_patron constant text := '^bot\+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@turnia\.invalid$';
BEGIN
  IF (NEW.email ~ v_patron OR (TG_OP = 'UPDATE' AND OLD.email ~ v_patron AND NEW.email IS DISTINCT FROM OLD.email))
     AND (TG_OP = 'INSERT' OR NEW.email IS DISTINCT FROM OLD.email)
     AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper)
     AND (pg_has_role(current_user, 'turnia_auth', 'MEMBER')
          OR pg_has_role(current_user, 'turnia_app', 'MEMBER')
          OR pg_has_role(current_user, 'turnia_worker', 'MEMBER')) THEN
    RAISE EXCEPTION 'that email is reserved for a service usuario'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'usuario_email_reservado';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER usuario_email_reservado
  BEFORE INSERT OR UPDATE OF email ON usuario
  FOR EACH ROW
  EXECUTE FUNCTION public.usuario_email_reservado();
--> statement-breakpoint

-- La membresia de un usuario Bot es 'staff' y del negocio cuyo id lleva en el email: nadie (ni un owner, ni el
-- worker, ni SQL directo) lo promueve a owner ni lo suma a otro negocio. DEFINER para leer usuario.email sin RLS.
CREATE FUNCTION public.membresia_bot_acotada()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $$
DECLARE
  v_email text;
BEGIN
  SELECT email INTO v_email FROM public.usuario WHERE id = NEW.usuario_id;
  IF v_email ~ '^bot\+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@turnia\.invalid$'
     AND (NEW.rol <> 'staff' OR v_email <> 'bot+' || NEW.negocio_id::text || '@turnia.invalid') THEN
    RAISE EXCEPTION 'the bot usuario is staff of its own negocio only'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'membresia_bot_acotada';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.membresia_bot_acotada() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER membresia_bot_acotada
  BEFORE INSERT OR UPDATE OF usuario_id, negocio_id, rol ON membresia
  FOR EACH ROW
  EXECUTE FUNCTION public.membresia_bot_acotada();
--> statement-breakpoint

-- Crea (o devuelve) el usuario Bot del negocio. Idempotente y segura bajo concurrencia.
CREATE FUNCTION public.asegurar_usuario_bot(p_negocio_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $$
DECLARE
  v_email text := 'bot+' || p_negocio_id::text || '@turnia.invalid';
  v_id uuid;
  v_rol public.rol;
BEGIN
  PERFORM 1 FROM public.negocio WHERE id = p_negocio_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'negocio % does not exist', p_negocio_id USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.usuario (email, nombre) VALUES (v_email, 'Bot')
    ON CONFLICT (email) DO NOTHING
    RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT id INTO v_id FROM public.usuario WHERE email = v_email;
  END IF;

  -- Un usuario con ese email que pueda autenticarse no es el Bot: no se adopta.
  IF EXISTS (SELECT 1 FROM public.account WHERE user_id = v_id)
     OR EXISTS (SELECT 1 FROM public.session WHERE user_id = v_id) THEN
    RAISE EXCEPTION 'usuario % has credentials: it is not a service usuario', v_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'usuario_bot_invalido';
  END IF;

  INSERT INTO public.membresia (usuario_id, negocio_id, rol) VALUES (v_id, p_negocio_id, 'staff')
    ON CONFLICT (usuario_id, negocio_id) DO NOTHING;
  SELECT rol INTO v_rol FROM public.membresia WHERE usuario_id = v_id AND negocio_id = p_negocio_id;
  IF v_rol IS DISTINCT FROM 'staff' THEN
    RAISE EXCEPTION 'bot usuario % is not staff of negocio %', v_id, p_negocio_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'usuario_bot_invalido';
  END IF;
  RETURN v_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.asegurar_usuario_bot(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.asegurar_usuario_bot(uuid) TO turnia_worker;
