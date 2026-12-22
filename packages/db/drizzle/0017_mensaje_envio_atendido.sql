ALTER TABLE "mensaje" ADD COLUMN "clave_envio" text;--> statement-breakpoint
ALTER TABLE "mensaje" ADD COLUMN "atendido_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "mensaje_entrante_pendiente_idx" ON "mensaje" USING btree ("creado_at") WHERE "mensaje"."direccion" = 'entrante' AND "mensaje"."atendido_at" IS NULL;--> statement-breakpoint
CREATE INDEX "mensaje_saliente_pendiente_idx" ON "mensaje" USING btree ("creado_at") WHERE "mensaje"."direccion" = 'saliente' AND "mensaje"."estado_envio" = 'pendiente';--> statement-breakpoint
ALTER TABLE "mensaje" ADD CONSTRAINT "mensaje_negocio_clave_envio_unique" UNIQUE("negocio_id","clave_envio");--> statement-breakpoint
ALTER TABLE "mensaje" ADD CONSTRAINT "mensaje_clave_envio_check" CHECK ("mensaje"."clave_envio" IS NULL OR (length("mensaje"."clave_envio") BETWEEN 1 AND 200 AND "mensaje"."direccion" = 'saliente'));--> statement-breakpoint
ALTER TABLE "mensaje" ADD CONSTRAINT "mensaje_atendido_check" CHECK ("mensaje"."atendido_at" IS NULL OR "mensaje"."direccion" = 'entrante');
--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- 0017 (Fase 5 · T5): idempotencia del envio y bandeja de pendientes del bot.
-- Arriba, lo que genera drizzle-kit. Abajo, a mano: backfill y grants por columna.
--   clave_envio  - solo salientes; unica por negocio: reintentar un envio encuentra el mensaje guardado.
--   atendido_at  - solo entrantes; NULL = el bot todavia no lo atendio (lo usan el job y su red de seguridad).
-- ---------------------------------------------------------------------------

-- Antes de esta migracion ningun bot respondia: los entrantes existentes no son "pendientes".
UPDATE mensaje SET atendido_at = creado_at WHERE direccion = 'entrante' AND atendido_at IS NULL;
--> statement-breakpoint
-- El worker escribe la clave al crear la respuesta (INSERT) y marca los entrantes atendidos (UPDATE).
-- El panel (turnia_app) no toca ninguna de las dos.
GRANT INSERT (clave_envio) ON mensaje TO turnia_worker;
--> statement-breakpoint
GRANT UPDATE (atendido_at) ON mensaje TO turnia_worker;
