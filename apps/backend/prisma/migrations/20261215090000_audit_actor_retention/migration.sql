-- IW-AUD-061: the audit trail keeps who did something after their account is deleted, and old rows
-- leave only through prune_audit_logs(), which never removes anything younger than 90 days.

-- Who did it, for rows whose user was deleted (userId becomes NULL)
ALTER TABLE "audit_logs" ADD COLUMN "actorLabel" TEXT;

-- Before a user row goes, copy their e-mail onto their audit rows. SECURITY DEFINER: works even
-- when the API's database role may not UPDATE audit_logs.
CREATE OR REPLACE FUNCTION audit_keep_actor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE audit_logs SET "actorLabel" = COALESCE(OLD.email, OLD.username, OLD.id)
  WHERE "userId" = OLD.id AND "actorLabel" IS NULL;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION audit_keep_actor() FROM PUBLIC;

DROP TRIGGER IF EXISTS users_audit_keep_actor ON "users";
CREATE TRIGGER users_audit_keep_actor BEFORE DELETE ON "users"
  FOR EACH ROW EXECUTE FUNCTION audit_keep_actor();

-- Retention: the only way the API's role removes audit rows (it has no DELETE on the table).
CREATE OR REPLACE FUNCTION prune_audit_logs(keep_days integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE removed integer;
BEGIN
  IF keep_days IS NULL OR keep_days < 90 THEN
    RAISE EXCEPTION 'audit logs are kept for at least 90 days (asked: %)', keep_days;
  END IF;
  DELETE FROM audit_logs WHERE "createdAt" < now() - make_interval(days => keep_days);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END $$;
REVOKE ALL ON FUNCTION prune_audit_logs(integer) FROM PUBLIC;
