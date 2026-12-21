-- Fase 3 (T2): stable `clave` per servicio/profesional (identity for the config assistant),
-- weekly francos and the "horarios propios" flag on profesional.
-- Existing rows are backfilled deterministically from the nombre (unaccented slug; duplicates
-- inside a negocio get "-<first 8 hex of id>"). FORCE ROW LEVEL SECURITY is lifted only for the
-- duration of the backfill (this migration runs in one transaction as the table owner); without
-- it the UPDATE would match no rows because there is no tenant context. franja_horaria is lifted
-- too because horarios_propios is derived from it: a profesional that already had own franjas
-- keeps them as its own horarios (otherwise a later apply would silently delete them).
ALTER TABLE "profesional" ADD COLUMN "clave" text DEFAULT replace(gen_random_uuid()::text, '-', '') NOT NULL;--> statement-breakpoint
ALTER TABLE "profesional" ADD COLUMN "dias_franco" smallint[] DEFAULT '{}'::smallint[] NOT NULL;--> statement-breakpoint
ALTER TABLE "profesional" ADD COLUMN "horarios_propios" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "servicio" ADD COLUMN "clave" text DEFAULT replace(gen_random_uuid()::text, '-', '') NOT NULL;--> statement-breakpoint
ALTER TABLE "servicio" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "profesional" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "franja_horaria" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE servicio t SET clave = CASE WHEN b.rn = 1 THEN b.slug ELSE b.slug || '-' || substr(replace(t.id::text, '-', ''), 1, 8) END
FROM (
  SELECT id, slug, row_number() OVER (PARTITION BY negocio_id, slug ORDER BY created_at, id) AS rn
  FROM (
    SELECT id, negocio_id, created_at,
      coalesce(nullif(trim(BOTH '-' FROM regexp_replace(translate(lower(nombre), 'áàâãäåéèêëíìîïóòôõöúùûüýÿñç', 'aaaaaaeeeeiiiiooooouuuuyync'), '[^a-z0-9]+', '-', 'g')), ''), 'servicio') AS slug
    FROM servicio
  ) x
) b
WHERE b.id = t.id;--> statement-breakpoint
UPDATE profesional t SET clave = CASE WHEN b.rn = 1 THEN b.slug ELSE b.slug || '-' || substr(replace(t.id::text, '-', ''), 1, 8) END
FROM (
  SELECT id, slug, row_number() OVER (PARTITION BY negocio_id, slug ORDER BY created_at, id) AS rn
  FROM (
    SELECT id, negocio_id, created_at,
      coalesce(nullif(trim(BOTH '-' FROM regexp_replace(translate(lower(nombre), 'áàâãäåéèêëíìîïóòôõöúùûüýÿñç', 'aaaaaaeeeeiiiiooooouuuuyync'), '[^a-z0-9]+', '-', 'g')), ''), 'profesional') AS slug
    FROM profesional
  ) x
) b
WHERE b.id = t.id;--> statement-breakpoint
ALTER TABLE "servicio" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "profesional" p SET horarios_propios = EXISTS (SELECT 1 FROM "franja_horaria" f WHERE f.profesional_id = p.id);--> statement-breakpoint
ALTER TABLE "franja_horaria" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "profesional" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "profesional" ADD CONSTRAINT "profesional_negocio_clave_unique" UNIQUE("negocio_id","clave");--> statement-breakpoint
ALTER TABLE "servicio" ADD CONSTRAINT "servicio_negocio_clave_unique" UNIQUE("negocio_id","clave");--> statement-breakpoint
ALTER TABLE "profesional" ADD CONSTRAINT "profesional_clave_check" CHECK ("profesional"."clave" ~ '^[a-z0-9]+(-[a-z0-9]+)*$');--> statement-breakpoint
ALTER TABLE "profesional" ADD CONSTRAINT "profesional_dias_franco_check" CHECK ("profesional"."dias_franco" <@ ARRAY[0, 1, 2, 3, 4, 5, 6]::smallint[]);--> statement-breakpoint
ALTER TABLE "servicio" ADD CONSTRAINT "servicio_clave_check" CHECK ("servicio"."clave" ~ '^[a-z0-9]+(-[a-z0-9]+)*$');
