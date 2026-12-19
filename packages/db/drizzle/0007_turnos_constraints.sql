-- Fase 2 (T2): constraints that Drizzle cannot express.
--
-- btree_gist lets a GiST exclusion constraint combine equality on scalar
-- columns (profesional_id, dia_semana, ...) with range overlap. The extension is
-- "trusted" since PostgreSQL 13, so the migrator role only needs CREATE on the
-- database (it must own the database or be a superuser); managed Postgres
-- offerings must allow btree_gist. Without it this migration fails.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint

-- S1: double booking is prevented by Postgres itself, not by application code.
-- Two active turnos of the same profesional cannot overlap on
-- [inicio, ocupado_hasta) (visible end + service margin, S11). Ranges are
-- half-open, so a turno may start exactly when the previous one stops
-- occupying the agenda. A 'cancelado' turno does not occupy anything, which is
-- how cancelling frees the slot. Violations raise SQLSTATE 23P01
-- (exclusion_violation); concurrent inserts serialize on the index entry, so
-- exactly one wins.
ALTER TABLE turno
  ADD CONSTRAINT turno_sin_doble_reserva
  EXCLUDE USING gist (
    profesional_id WITH =,
    tstzrange(inicio, ocupado_hasta, '[)') WITH &&
  )
  WHERE (estado IN ('reservado', 'completado', 'ausente'));
--> statement-breakpoint

-- S5: franjas of the same (negocio, profesional or negocio-wide, day) cannot
-- overlap; split shifts (10-13 and 16-20) and back-to-back franjas are fine.
-- time has no built-in range type, so each franja is projected onto a dummy day.
-- A null profesional_id (horario del negocio) is mapped to the nil uuid so that
-- negocio-wide franjas also exclude each other.
ALTER TABLE franja_horaria
  ADD CONSTRAINT franja_horaria_sin_solape
  EXCLUDE USING gist (
    negocio_id WITH =,
    (coalesce(profesional_id, '00000000-0000-0000-0000-000000000000'::uuid)) WITH =,
    dia_semana WITH =,
    tsrange(date '2000-01-01' + desde, date '2000-01-01' + hasta, '[)') WITH &&
  );
--> statement-breakpoint

-- profesional.usuario_id (future staff login) must belong to a member of the
-- SAME negocio: a plain FK to usuario would let one tenant point at any user.
-- If the membership goes away, only usuario_id is cleared (PostgreSQL 15+).
ALTER TABLE profesional
  ADD CONSTRAINT profesional_membresia_fk
  FOREIGN KEY (usuario_id, negocio_id) REFERENCES membresia (usuario_id, negocio_id)
  ON DELETE SET NULL (usuario_id);
