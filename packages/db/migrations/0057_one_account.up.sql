-- What the service calls this account, from its last sign-in, so that people see a name and not an ID. NULL: not signed in since this was kept.
ALTER TABLE identities ADD COLUMN name text;
-- Whose sessions a removal ended. Kept here, because a session that is in use at that moment can't be deleted by it.
-- Its time is when it is written, not when its transaction began: a sign-in may have come in between, while it waited for the lock.
ALTER TABLE people_changes ADD COLUMN user_id uuid, ALTER COLUMN at SET DEFAULT clock_timestamp();
-- What the owner's yes is for: the chat accounts the person had when the owner signed in, with which account they did, and the session of archie's
-- page that vouched, if one did.
ALTER TABLE people_proposals ADD COLUMN about text[], ADD COLUMN signed_as text, ADD COLUMN signed_workspace text, ADD COLUMN signed_link uuid,
  ADD COLUMN session_hash text;
-- The owner signed in without a link: over when that is switched off.
ALTER TABLE web_sessions ADD COLUMN without_link boolean NOT NULL DEFAULT false;

-- Is this session of archie's page still good? Not once its person was taken off the list, or the account that signed in was disconnected, after it
-- began: being let in or connected again later doesn't bring it back.
CREATE FUNCTION web_session_lives(p_hash text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM web_sessions s WHERE s.id_hash = p_hash AND s.expires_at > now()
    AND (s.opened_by IS NULL OR EXISTS (SELECT 1 FROM identities i WHERE i.user_id = s.user_id AND i.surface || ':' || i.external_user_id = s.opened_by AND i.created_at <= s.created_at))
    AND NOT EXISTS (SELECT 1 FROM people_changes c WHERE c.action = 'remove' AND c.user_id = s.user_id AND c.at >= s.created_at))
$f$;

-- Is this chat account one of the owner's: the one on record, or another one of the same archie account? p_workspace: NULL for any.
CREATE FUNCTION people_owners(p_person text, p_workspace text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM people_policy p
    JOIN identities o ON (o.surface, o.workspace_id, o.external_user_id) = (split_part(p.owner, ':', 1), p.owner_workspace, split_part(p.owner, ':', 2))
    JOIN identities i ON i.user_id = o.user_id
    WHERE i.surface = split_part(p_person, ':', 1) AND i.external_user_id = split_part(p_person, ':', 2) AND (p_workspace IS NULL OR i.workspace_id = p_workspace))
$f$;

-- All chat accounts of the person this one belongs to, with this one, always in the same order.
CREATE FUNCTION people_same(p_person text) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT array_agg(DISTINCT x.person ORDER BY x.person) FROM (SELECT p_person AS person
    UNION SELECT o.surface || ':' || o.external_user_id FROM identities i JOIN identities o ON o.user_id = i.user_id
    WHERE i.surface = split_part(p_person, ':', 1) AND i.external_user_id = split_part(p_person, ':', 2) AND i.surface <> 'web' AND o.surface <> 'web') x
$f$;

-- One person as the owner is shown them: their name, and each chat account with its own.
CREATE FUNCTION people_entry(p_person text, p_tools boolean, p_owner boolean) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT jsonb_build_object('person', p_person, 'tools', p_tools, 'owner', p_owner, 'name', max(x.called), 'accounts',
    coalesce(jsonb_agg(jsonb_build_object('surface', x.surface, 'id', x.external_user_id, 'name', x.name) ORDER BY x.created_at, x.surface) FILTER (WHERE x.surface IS NOT NULL),
      jsonb_build_array(jsonb_build_object('surface', split_part(p_person, ':', 1), 'id', split_part(p_person, ':', 2), 'name', NULL))))
  FROM (SELECT o.surface, o.external_user_id, o.name, o.created_at, u.display_name AS called FROM identities o JOIN users u ON u.id = o.user_id
    WHERE o.surface <> 'web' AND o.user_id = (SELECT i.user_id FROM identities i
      WHERE i.surface = split_part(p_person, ':', 1) AND i.external_user_id = split_part(p_person, ':', 2) AND i.surface <> 'web' ORDER BY i.created_at LIMIT 1)) x
$f$;

-- Everybody who may use archie, one entry for each person, the owner first.
CREATE FUNCTION people_listed() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT jsonb_build_array(people_entry(p.owner, true, true)) || coalesce((SELECT jsonb_agg(people_entry(g.person, g.tools, false) ORDER BY g.person)
    FROM (SELECT min(l.person) AS person, bool_or(l.tools) AS tools FROM people l WHERE NOT people_owners(l.person, NULL) GROUP BY people_same(l.person)) g), '[]')
  FROM people_policy p
$f$;

-- May this chat account use archie (or, with p_tools, connect their own tools) now? It may if any account of the same person is on the list.
-- No policy: nobody. Held after a restore: only the owner, by the account on record, because the backup's links are not confirmed either.
-- The shared lock lasts as long as the caller's transaction, so what that transaction admits comes before a removal or not at all.
CREATE OR REPLACE FUNCTION people_may(p_person text, p_tools boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR p_person IS NULL OR p_tools IS NULL THEN RETURN false; END IF;
  IF p_person = policy.owner THEN RETURN true; END IF;
  -- archie's own page is the owner's alone: nobody can be put on the list for it.
  IF split_part(p_person, ':', 1) = 'web' THEN RETURN people_owners(p_person, ''); END IF;
  IF policy.held THEN RETURN false; END IF;
  RETURN people_owners(p_person, NULL) OR EXISTS (SELECT 1 FROM people WHERE person = ANY (people_same(p_person)) AND (tools OR NOT p_tools));
END
$f$;

CREATE OR REPLACE FUNCTION people_propose(p_surface text, p_workspace text, p_actor text, p_channel text, p_action text, p_person text, p_tools boolean, p_delivery text)
RETURNS TABLE (status text, proposal uuid) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
  had boolean; -- whether they may connect tools; NULL: not on the list
  made uuid;
  fresh boolean;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR p_surface IS NULL OR p_surface NOT IN ('slack', 'discord') OR p_actor IS NULL OR p_workspace IS NULL
    OR NOT ((p_surface || ':' || p_actor, p_workspace) = (policy.owner, policy.owner_workspace) OR (NOT policy.held AND people_owners(p_surface || ':' || p_actor, p_workspace))) THEN
    RETURN QUERY SELECT 'not_owner', NULL::uuid; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM owner_dms d WHERE d.surface = p_surface AND d.workspace_id = p_workspace AND d.external_user_id = p_actor
      AND d.channel_id = p_channel AND (d.app = policy.owner_app OR p_surface <> split_part(policy.owner, ':', 1))) THEN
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
  IF p_person = policy.owner OR people_owners(p_person, NULL) THEN RETURN QUERY SELECT 'owner', NULL::uuid; RETURN; END IF;
  SELECT bool_or(tools) INTO had FROM people WHERE person = ANY (people_same(p_person));
  IF (p_action = 'remove' AND had IS NULL) OR (p_action = 'allow' AND had = p_tools) THEN
    RETURN QUERY SELECT 'no_change', NULL::uuid; RETURN;
  END IF;
  IF NOT fresh THEN RETURN QUERY SELECT 'repeat', NULL::uuid; RETURN; END IF;
  DELETE FROM people_proposals;
  INSERT INTO people_proposals (revision, action, person, tools, expires_at, delivery)
    VALUES (policy.revision, p_action, p_person, p_action = 'allow' AND p_tools, now() + interval '10 minutes', p_delivery) RETURNING id INTO made;
  RETURN QUERY SELECT 'proposed', made;
END
$f$;

-- Whose session this is, if it is good for what can't be taken back: its account may use archie now, and signed in within two hours (FRESH_MS in
-- apps/web/src/access.js). Without a policy the list is in the settings, and web asks there. A sign-out comes before this, or after the caller's transaction.
CREATE FUNCTION web_session_sure(p_hash text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM 1 FROM web_sessions WHERE id_hash = p_hash FOR SHARE;
  RETURN (SELECT s.user_id FROM web_sessions s WHERE s.id_hash = p_hash AND s.opened_by IS NOT NULL AND s.created_at > clock_timestamp() - interval '2 hours'
    AND web_session_lives(p_hash) AND (NOT EXISTS (SELECT 1 FROM people_policy) OR people_may(s.opened_by, false)));
END
$f$;

-- A proposal the owner has signed in for and that still is what it was then: the same chat accounts, the owner's own account that signed in (not one
-- that was disconnected and linked again: signed_link is that link), and the session if one vouched.
CREATE FUNCTION people_answered(p_proposal uuid, p_proof text) RETURNS SETOF people_proposals LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.* FROM people_open(p_proposal) a WHERE a.proof_hash = p_proof AND (a.person IS NULL OR a.about = people_same(a.person))
    AND (EXISTS (SELECT 1 FROM people_policy WHERE (owner, owner_workspace) = (a.signed_as, a.signed_workspace)) OR (EXISTS (SELECT 1 FROM identities i WHERE i.id = a.signed_link) AND people_owners(a.signed_as, a.signed_workspace)))
    AND (a.session_hash IS NULL OR web_session_sure(a.session_hash) IS NOT NULL)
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
  IF NOT EXISTS (SELECT 1 FROM people_policy WHERE (owner, owner_workspace) = (p_surface || ':' || p_actor, p_workspace)
      OR (NOT held AND p_workspace IS NOT NULL AND people_owners(p_surface || ':' || p_actor, p_workspace))) THEN
    RETURN QUERY SELECT 'not_owner', NULL::uuid; RETURN;
  END IF;
  UPDATE people_proposals SET proof_hash = p_proof, session_hash = NULL, about = people_same(person), signed_as = p_surface || ':' || p_actor, signed_workspace = p_workspace,
    signed_link = (SELECT i.id FROM identities i WHERE (i.surface, i.workspace_id, i.external_user_id) = (p_surface, p_workspace, p_actor)) WHERE id = asked;
  RETURN QUERY SELECT 'signed', asked;
END
$f$;

-- It wasn't a sign-in of its own but this session's: the proof ends with it.
CREATE FUNCTION people_vouched(p_proposal uuid, p_proof text, p_session text) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE people_proposals SET session_hash = p_session WHERE id = p_proposal AND proof_hash = p_proof AND p_session IS NOT NULL RETURNING true
$f$;

-- What the owner is shown after it: the change, who it is about, and the whole list as it is now.
DROP FUNCTION people_shown(uuid, text);
CREATE FUNCTION people_shown(p_proposal uuid, p_proof text) RETURNS TABLE (action text, person text, tools boolean, held boolean, owner text, list jsonb, asked jsonb) LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.action, a.person, a.tools, p.held, p.owner, people_listed(), CASE WHEN a.person IS NOT NULL THEN people_entry(a.person, a.tools, false) END
  FROM people_answered(p_proposal, p_proof) a CROSS JOIN people_policy p
$f$;

-- Which chat account is the owner's one on record, for that person themselves; NULL for everybody else.
CREATE FUNCTION people_recorded(p_user uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT p.owner FROM people_policy p JOIN identities o ON (o.surface, o.workspace_id, o.external_user_id) = (split_part(p.owner, ':', 1), p.owner_workspace, split_part(p.owner, ':', 2))
  WHERE o.user_id = p_user
$f$;

-- The same to the owner who is signed in to archie's page already and only wants to look. Never a change, and not after a restore.
CREATE FUNCTION people_look(p_proposal uuid, p_user uuid) RETURNS TABLE (action text, person text, tools boolean, held boolean, owner text, list jsonb, asked jsonb) LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.action, a.person, a.tools, p.held, p.owner, people_listed(), CASE WHEN a.person IS NOT NULL THEN people_entry(a.person, a.tools, false) END
  FROM people_open(p_proposal) a CROSS JOIN people_policy p WHERE a.action = 'look' AND NOT p.held AND people_recorded(p_user) IS NOT NULL
$f$;

CREATE OR REPLACE FUNCTION people_confirm(p_proposal uuid, p_proof text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
  asked people_proposals%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  SELECT * INTO asked FROM people_answered(p_proposal, p_proof);
  IF asked.id IS NULL OR (asked.action = 'look' AND NOT policy.held)
    OR people_owners(asked.person, NULL) /* linked to the owner since it was asked */ THEN RETURN 'over'; END IF;
  IF asked.action = 'allow' THEN
    DELETE FROM people WHERE person = ANY (people_same(asked.person));
    INSERT INTO people (person, tools) VALUES (asked.person, asked.tools);
  ELSIF asked.action = 'remove' THEN
    DELETE FROM people WHERE person = ANY (people_same(asked.person));
    -- One that is in use this moment holds its row and waits for the lock above. The change written down below ends that one (web_session_lives).
    DELETE FROM web_sessions WHERE id_hash IN (SELECT s.id_hash FROM web_sessions s JOIN identities i ON i.user_id = s.user_id
      WHERE i.surface || ':' || i.external_user_id = asked.person FOR UPDATE OF s SKIP LOCKED);
  END IF;
  UPDATE people_proposals SET used_at = now(), proof_hash = NULL WHERE id = asked.id;
  UPDATE people_policy SET revision = policy.revision + 1, held = policy.held AND asked.action <> 'look';
  INSERT INTO people_changes (revision, action, person, tools, by_owner, at, user_id)
    VALUES (policy.revision + 1, CASE asked.action WHEN 'look' THEN 'keep' ELSE asked.action END, asked.person, asked.tools, policy.owner, clock_timestamp(), (SELECT i.user_id FROM identities i
      WHERE i.surface || ':' || i.external_user_id = asked.person AND i.surface <> 'web' ORDER BY i.created_at LIMIT 1));
  RETURN 'done';
END
$f$;

-- The person takes one of their chat accounts off their archie. That account has no access any more, unless it is let in again.
CREATE FUNCTION account_disconnect(p_session text, p_surface text, p_workspace text, p_id text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  p_user uuid;
  gone text := p_surface || ':' || p_id;
  stays identities%ROWTYPE;
  had boolean;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  p_user := web_session_sure(p_session); -- only now: they may have been taken off the list while this waited
  IF p_user IS NULL THEN RETURN 'sign_in_again'; END IF;
  PERFORM 1 FROM users WHERE id = p_user AND deleting_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'over'; END IF;
  PERFORM 1 FROM identities WHERE (user_id, surface, workspace_id, external_user_id) = (p_user, p_surface, p_workspace, p_id) AND surface <> 'web' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'over'; END IF;
  IF EXISTS (SELECT 1 FROM people_policy WHERE (owner, owner_workspace) = (gone, p_workspace)) THEN RETURN 'owner_account'; END IF;
  SELECT * INTO stays FROM identities WHERE user_id = p_user AND surface <> 'web' AND (surface, workspace_id, external_user_id) <> (p_surface, p_workspace, p_id) ORDER BY created_at, id LIMIT 1;
  IF NOT FOUND THEN RETURN 'last_account'; END IF;
  -- The place on the list stays with the person, whichever of their accounts it was given to.
  SELECT bool_or(tools) INTO had FROM people WHERE person = ANY (people_same(gone));
  IF had IS NOT NULL THEN
    DELETE FROM people WHERE person = ANY (people_same(gone));
    IF NOT people_owners(gone, NULL) THEN INSERT INTO people (person, tools) VALUES (stays.surface || ':' || stays.external_user_id, had); END IF;
    UPDATE people_policy SET revision = revision + 1;
    INSERT INTO people_changes (revision, action, person, tools, by_owner) SELECT revision, 'disconnect', gone, had, stays.surface || ':' || stays.external_user_id FROM people_policy;
  END IF;
  -- What waits for an answer in that account's direct message ends, and what bots send by themselves goes to the account that stays.
  UPDATE tool_approvals SET status = 'cancelled' WHERE user_id = p_user AND card_surface = p_surface AND card_workspace = p_workspace AND status IN ('pending', 'approved');
  UPDATE bots SET home_channel = jsonb_build_object('surface', stays.surface, 'workspaceId', stays.workspace_id, 'externalUserId', stays.external_user_id)
    WHERE user_id = p_user AND home_channel->>'surface' = p_surface AND home_channel->>'externalUserId' = p_id;
  DELETE FROM web_sessions WHERE id_hash IN (SELECT s.id_hash FROM web_sessions s WHERE s.user_id = p_user AND s.opened_by = gone FOR UPDATE SKIP LOCKED);
  DELETE FROM connect_links WHERE (surface, workspace_id, external_user_id) = (p_surface, p_workspace, p_id);
  DELETE FROM identities WHERE (user_id, surface, workspace_id, external_user_id) = (p_user, p_surface, p_workspace, p_id);
  RETURN 'done';
END
$f$;

-- A chat account that has an archie of its own joins the one of whoever has this session, who just signed in to both. Only if nothing was ever made in the other
-- one: then that empty account is removed. p_go: false only asks whether it could.
CREATE FUNCTION account_move(p_session text, p_surface text, p_workspace text, p_id text, p_name text, p_go boolean) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  p_user uuid;
  other uuid;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  p_user := web_session_sure(p_session);
  IF p_user IS NULL THEN RETURN 'sign_in_again'; END IF;
  PERFORM 1 FROM users WHERE id = p_user AND deleting_at IS NULL FOR SHARE;
  IF NOT FOUND OR p_surface = 'web' OR EXISTS (SELECT 1 FROM identities WHERE user_id = p_user AND surface = p_surface) THEN RETURN 'over'; END IF;
  SELECT user_id INTO other FROM identities WHERE (surface, workspace_id, external_user_id) = (p_surface, p_workspace, p_id);
  IF NOT FOUND THEN RETURN 'over'; END IF;
  -- The owner's archie stays the owner's: they add the other account from there.
  IF people_owners(p_surface || ':' || p_id, p_workspace) THEN RETURN 'owner_account'; END IF;
  -- Not waiting for it: whoever holds it may be waiting for the lock above.
  PERFORM 1 FROM users WHERE id = other FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN 'over'; END IF;
  IF EXISTS (SELECT 1 FROM users WHERE id = other AND (deleting_at IS NOT NULL OR home_disk_id IS NOT NULL OR profile_disk_id IS NOT NULL OR sandbox_id IS NOT NULL
        OR claude_auth IS NOT NULL OR claude_signed_in))
    OR EXISTS (SELECT 1 FROM identities WHERE user_id = other AND (surface, workspace_id, external_user_id) <> (p_surface, p_workspace, p_id))
    OR EXISTS (SELECT 1 FROM bots WHERE user_id = other) OR EXISTS (SELECT 1 FROM connections WHERE user_id = other) OR EXISTS (SELECT 1 FROM connection_secrets WHERE user_id = other)
    OR EXISTS (SELECT 1 FROM usage_events WHERE user_id = other) OR EXISTS (SELECT 1 FROM run_launches WHERE user_id = other) OR EXISTS (SELECT 1 FROM machine_slots WHERE user_id = other)
    OR EXISTS (SELECT 1 FROM chores WHERE user_id = other) OR EXISTS (SELECT 1 FROM discord_secrets WHERE user_id = other)
    OR EXISTS (SELECT 1 FROM profile_facts WHERE user_id = other) OR EXISTS (SELECT 1 FROM profiles WHERE user_id = other AND saved_facts > 0) THEN RETURN 'not_empty'; END IF;
  IF NOT p_go THEN RETURN 'can'; END IF;
  DELETE FROM users WHERE id = other;
  INSERT INTO identities (user_id, surface, workspace_id, external_user_id, name) VALUES (p_user, p_surface, p_workspace, p_id, p_name);
  RETURN 'done';
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.people_owners(text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_owners(text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.people_same(text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_same(text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.people_entry(text, boolean, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_entry(text, boolean, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.people_listed() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_listed() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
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
  EXECUTE format('ALTER FUNCTION %I.people_recorded(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_recorded(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_recorded(uuid) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.people_look(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_look(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_look(uuid, uuid) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.account_disconnect(text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_disconnect(text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_disconnect(text, text, text, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.account_move(text, text, text, text, text, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_move(text, text, text, text, text, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_move(text, text, text, text, text, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.web_session_lives(text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.web_session_lives(text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.web_session_lives(text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.people_answered(uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_answered(uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.people_vouched(uuid, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_vouched(uuid, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_vouched(uuid, text, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.web_session_sure(text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.web_session_sure(text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
END
$grants$;
