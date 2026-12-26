-- Telegram and archie's own page can be places to talk to a bot. A sign-in link (connect_links) stays with Slack and Discord.
ALTER TABLE identities DROP CONSTRAINT identities_surface_check,
  ADD CONSTRAINT identities_surface_check CHECK (surface IN ('slack', 'discord', 'telegram', 'web')),
  -- On the page the account is the person's archie account itself, so no row can stand for somebody else.
  ADD CONSTRAINT identities_web_check CHECK (surface <> 'web' OR (workspace_id = '' AND external_user_id = user_id::text));
ALTER TABLE threads DROP CONSTRAINT threads_surface_check, ADD CONSTRAINT threads_surface_check CHECK (surface IN ('slack', 'discord', 'telegram', 'web'));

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
  IF split_part(p_person, ':', 1) IN ('telegram', 'web') THEN
    RETURN EXISTS (SELECT 1 FROM identities i JOIN identities o ON o.user_id = i.user_id
      WHERE (i.surface, i.workspace_id, i.external_user_id) = (split_part(p_person, ':', 1), '', substr(p_person, strpos(p_person, ':') + 1))
        AND (o.surface, o.workspace_id, o.external_user_id) = (split_part(policy.owner, ':', 1), policy.owner_workspace, split_part(policy.owner, ':', 2)));
  END IF;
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
