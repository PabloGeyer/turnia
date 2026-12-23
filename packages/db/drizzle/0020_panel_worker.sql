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
