-- What was said there can't be kept: the version before has no place for it.
DELETE FROM threads WHERE surface NOT IN ('slack', 'discord');
DELETE FROM identities WHERE surface NOT IN ('slack', 'discord');
ALTER TABLE threads DROP CONSTRAINT threads_surface_check, ADD CONSTRAINT threads_surface_check CHECK (surface IN ('slack', 'discord'));
ALTER TABLE identities DROP CONSTRAINT identities_web_check, DROP CONSTRAINT identities_surface_check, ADD CONSTRAINT identities_surface_check CHECK (surface IN ('slack', 'discord'));

-- May this person use archie (or, with p_tools, connect their own tools) now? No policy: nobody. Held after a restore: only the owner.
-- The shared lock lasts as long as the caller's transaction, so what that transaction admits comes before a removal or not at all.
CREATE OR REPLACE FUNCTION people_may(p_person text, p_tools boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR p_person IS NULL OR p_tools IS NULL THEN RETURN false; END IF;
  IF p_person = policy.owner THEN RETURN true; END IF;
  RETURN NOT policy.held AND EXISTS (SELECT 1 FROM people WHERE person = p_person AND (tools OR NOT p_tools));
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.people_may(text, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_may(text, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_worker');
END
$grants$;
