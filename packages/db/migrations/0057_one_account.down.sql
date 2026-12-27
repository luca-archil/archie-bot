-- The accounts stay linked; each one needs its own place on the list again, as before.
DROP FUNCTION account_move(text, text, text, text, text, boolean);
DROP FUNCTION account_disconnect(text, text, text, text);
DROP FUNCTION people_look(uuid, uuid);
DROP FUNCTION people_recorded(uuid);
DROP FUNCTION people_shown(uuid, text);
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
  IF split_part(p_person, ':', 1) = 'web' THEN
    RETURN EXISTS (SELECT 1 FROM identities i JOIN identities o ON o.user_id = i.user_id
      WHERE (i.surface, i.workspace_id, i.external_user_id) = ('web', '', substr(p_person, strpos(p_person, ':') + 1))
        AND (o.surface, o.workspace_id, o.external_user_id) = (split_part(policy.owner, ':', 1), policy.owner_workspace, split_part(policy.owner, ':', 2)));
  END IF;
  RETURN NOT policy.held AND EXISTS (SELECT 1 FROM people WHERE person = p_person AND (tools OR NOT p_tools));
END
$f$;

CREATE OR REPLACE FUNCTION people_propose(p_surface text, p_workspace text, p_actor text, p_channel text, p_action text, p_person text, p_tools boolean, p_delivery text)
RETURNS TABLE (status text, proposal uuid) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
  had people%ROWTYPE;
  made uuid;
  fresh boolean;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR (p_surface || ':' || p_actor) IS DISTINCT FROM policy.owner OR p_workspace IS DISTINCT FROM policy.owner_workspace THEN
    RETURN QUERY SELECT 'not_owner', NULL::uuid; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM owner_dms d WHERE d.surface = p_surface AND d.workspace_id = p_workspace AND d.external_user_id = p_actor
      AND d.channel_id = p_channel AND d.app = policy.owner_app) THEN
    RETURN QUERY SELECT 'elsewhere', NULL::uuid; RETURN;
  END IF;
  IF p_delivery IS NULL OR p_delivery = '' THEN RETURN QUERY SELECT 'bad_request', NULL::uuid; RETURN; END IF;
  INSERT INTO surface_events (dedupe_key) VALUES ('people:' || p_delivery) ON CONFLICT DO NOTHING;
  fresh := FOUND;
  IF NOT fresh THEN
    SELECT o.id INTO made FROM people_proposals a CROSS JOIN LATERAL people_open(a.id) o WHERE a.delivery = p_delivery;
    IF made IS NOT NULL THEN RETURN QUERY SELECT 'proposed', made; RETURN; END IF;
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('allow', 'remove', 'look') OR p_tools IS NULL OR (p_action = 'look') <> (p_person IS NULL)
    OR p_person !~ '^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$' THEN
    RETURN QUERY SELECT 'bad_request', NULL::uuid; RETURN;
  END IF;
  IF p_person = policy.owner THEN RETURN QUERY SELECT 'owner', NULL::uuid; RETURN; END IF;
  SELECT * INTO had FROM people WHERE person = p_person;
  IF (p_action = 'remove' AND had.person IS NULL) OR (p_action = 'allow' AND had.person IS NOT NULL AND had.tools = p_tools) THEN
    RETURN QUERY SELECT 'no_change', NULL::uuid; RETURN;
  END IF;
  IF NOT fresh THEN RETURN QUERY SELECT 'repeat', NULL::uuid; RETURN; END IF;
  DELETE FROM people_proposals;
  INSERT INTO people_proposals (revision, action, person, tools, expires_at, delivery)
    VALUES (policy.revision, p_action, p_person, p_action = 'allow' AND p_tools, now() + interval '10 minutes', p_delivery) RETURNING id INTO made;
  RETURN QUERY SELECT 'proposed', made;
END
$f$;

CREATE OR REPLACE FUNCTION people_signed(p_state text, p_surface text, p_workspace text, p_actor text, p_proof text) RETURNS TABLE (status text, proposal uuid)
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  asked uuid;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  UPDATE people_proposals SET state_hash = NULL WHERE state_hash = p_state RETURNING id INTO asked;
  IF asked IS NULL OR p_proof IS NULL OR p_proof !~ '^[0-9a-f]{64}$' OR NOT EXISTS (SELECT 1 FROM people_open(asked)) THEN
    RETURN QUERY SELECT 'over', NULL::uuid; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM people_policy WHERE owner = p_surface || ':' || p_actor AND owner_workspace = p_workspace) THEN
    RETURN QUERY SELECT 'not_owner', NULL::uuid; RETURN;
  END IF;
  UPDATE people_proposals SET proof_hash = p_proof WHERE id = asked;
  RETURN QUERY SELECT 'signed', asked;
END
$f$;

CREATE OR REPLACE FUNCTION people_shown(p_proposal uuid, p_proof text) RETURNS TABLE (action text, person text, tools boolean, held boolean, owner text, list jsonb)
LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.action, a.person, a.tools, p.held, p.owner,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('person', l.person, 'tools', l.tools) ORDER BY l.person), '[]') FROM people l)
  FROM people_open(p_proposal) a CROSS JOIN people_policy p WHERE a.proof_hash = p_proof
$f$;

CREATE OR REPLACE FUNCTION people_confirm(p_proposal uuid, p_proof text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
  asked people_proposals%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  SELECT * INTO asked FROM people_open(p_proposal) a WHERE a.proof_hash = p_proof;
  IF asked.id IS NULL OR (asked.action = 'look' AND NOT policy.held) THEN RETURN 'over'; END IF;
  IF asked.action = 'allow' THEN
    INSERT INTO people (person, tools) VALUES (asked.person, asked.tools) ON CONFLICT (person) DO UPDATE SET tools = excluded.tools;
  ELSIF asked.action = 'remove' THEN
    DELETE FROM people WHERE person = asked.person;
  END IF;
  UPDATE people_proposals SET used_at = now(), proof_hash = NULL WHERE id = asked.id;
  UPDATE people_policy SET revision = policy.revision + 1, held = policy.held AND asked.action <> 'look';
  INSERT INTO people_changes (revision, action, person, tools, by_owner)
    VALUES (policy.revision + 1, CASE asked.action WHEN 'look' THEN 'keep' ELSE asked.action END, asked.person, asked.tools, policy.owner);
  RETURN 'done';
END
$f$;

DROP FUNCTION people_vouched(uuid, text, text);
DROP FUNCTION people_answered(uuid, text);
DROP FUNCTION web_session_sure(text);
DROP FUNCTION web_session_lives(text);
DROP FUNCTION people_listed();
DROP FUNCTION people_entry(text, boolean, boolean);
DROP FUNCTION people_same(text);
DROP FUNCTION people_owners(text, text);
ALTER TABLE people_proposals DROP COLUMN about, DROP COLUMN signed_as, DROP COLUMN signed_workspace, DROP COLUMN signed_link, DROP COLUMN session_hash;
ALTER TABLE web_sessions DROP COLUMN without_link;
ALTER TABLE people_changes DROP COLUMN user_id, ALTER COLUMN at SET DEFAULT now();
ALTER TABLE identities DROP COLUMN name;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.people_may(text, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_may(text, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.people_propose(text, text, text, text, text, text, boolean, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_propose(text, text, text, text, text, text, boolean, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_propose(text, text, text, text, text, text, boolean, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.people_signed(text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_signed(text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_signed(text, text, text, text, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.people_shown(uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_shown(uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_shown(uuid, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.people_confirm(uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_confirm(uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_confirm(uuid, text) TO %I', s, 'archie_web');
END
$grants$;
