-- A negocio must always keep at least one owner: otherwise nobody can manage
-- it (rename, delete, add members) and it is orphaned for good. Removing or
-- demoting the last owner is rejected; deleting the negocio itself (which
-- cascades to membresia) is still allowed.
--
-- The trigger is a deferred constraint trigger so it checks the final state at
-- commit: a transaction may hand ownership over (add the new owner, remove the
-- old one) in any order. Under ON DELETE CASCADE the negocio row is already
-- gone when the check runs, so deleting a negocio passes.
--
-- SECURITY DEFINER + row_security = off: the check must see every membership
-- of the negocio, not only the rows the acting role can read through RLS.
--
-- Concurrency: without a lock, two owners demoting each other in parallel
-- would each see the other still as owner and both commit, leaving zero
-- owners. Locking the negocio row serializes the checks of one negocio; the
-- function is VOLATILE, so under READ COMMITTED the count after the lock is
-- taken sees the other transaction's committed change and fails.

CREATE OR REPLACE FUNCTION membresia_conserva_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET row_security = off
AS $$
BEGIN
  PERFORM 1 FROM negocio WHERE id = OLD.negocio_id FOR UPDATE;
  IF FOUND
     AND NOT EXISTS (
       SELECT 1 FROM membresia WHERE negocio_id = OLD.negocio_id AND rol = 'owner'
     ) THEN
    RAISE EXCEPTION 'negocio % must keep at least one owner', OLD.negocio_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION membresia_conserva_owner() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER membresia_conserva_owner
  AFTER UPDATE OF rol, negocio_id OR DELETE ON membresia
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION membresia_conserva_owner();
