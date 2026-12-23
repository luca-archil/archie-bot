-- Who may use archie, in the database. Empty until the launcher begins it, and until then nobody is let in by it.
-- Both parts are built by packages/db/src (people.js and runtime.js); a test keeps them equal.

CREATE TABLE people_policy (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  revision bigint NOT NULL DEFAULT 1,
  generation text NOT NULL CHECK (generation <> ''),
  held boolean NOT NULL,
  owner text NOT NULL CHECK (owner ~ '^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$'),
  owner_workspace text NOT NULL CHECK ((owner_workspace <> '') = (owner LIKE 'slack:%')),
  owner_app text NOT NULL CHECK (owner_app <> '')
);
CREATE TABLE people (
  person text PRIMARY KEY CHECK (person ~ '^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$'),
  tools boolean NOT NULL DEFAULT false
);
CREATE TABLE people_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision bigint NOT NULL,
  action text NOT NULL CHECK (action IN ('allow', 'remove', 'look')),
  person text CHECK ((person IS NULL) = (action = 'look')),
  tools boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  delivery text NOT NULL,
  state_hash text UNIQUE,
  proof_hash text
);
CREATE TABLE people_changes (
  revision bigint PRIMARY KEY,
  action text NOT NULL,
  person text,
  tools boolean,
  by_owner text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
-- Which chat account signed in for a web session, as service:id. Taken off the list, that account's sessions end, whatever else is linked.
ALTER TABLE web_sessions ADD COLUMN opened_by text;

-- May this person use archie (or, with p_tools, connect their own tools) now? No policy: nobody. Held after a restore: only the owner.
-- The shared lock lasts as long as the caller's transaction, so what that transaction admits comes before a removal or not at all.
CREATE FUNCTION people_may(p_person text, p_tools boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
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

-- The owner asks for a change, in their recorded one-to-one direct message with archie's own app. Nothing changes yet. The newest one counts.
-- p_delivery: the service's id for this message. Delivered again it gets the same proposal, or 'repeat' once that is over: it never replaces one.
CREATE FUNCTION people_propose(p_surface text, p_workspace text, p_actor text, p_channel text, p_action text, p_person text, p_tools boolean, p_delivery text)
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

-- A proposal that can still be acted on: not used, not late, and the list is the one it was made on. Only for the routines below.
CREATE FUNCTION people_open(p_proposal uuid) RETURNS SETOF people_proposals LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.* FROM people_proposals a JOIN people_policy p ON p.revision = a.revision
  WHERE a.id = p_proposal AND a.used_at IS NULL AND a.expires_at > clock_timestamp() AND a.person IS DISTINCT FROM p.owner
$f$;

-- Web begins a new sign-in for one proposal: which account has to sign in, and nothing about the proposal. A second one replaces the first.
CREATE FUNCTION people_start(p_proposal uuid, p_state text) RETURNS TABLE (surface text, workspace text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  IF p_state IS NULL OR p_state !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  UPDATE people_proposals SET state_hash = p_state, proof_hash = NULL WHERE id IN (SELECT id FROM people_open(p_proposal));
  IF FOUND THEN RETURN QUERY SELECT split_part(owner, ':', 1), owner_workspace FROM people_policy; END IF;
END
$f$;

-- Who came back from that sign-in, by Slack's or Discord's word to web. It counts once, whoever it was. For the owner, p_proof opens the proposal.
CREATE FUNCTION people_signed(p_state text, p_surface text, p_workspace text, p_actor text, p_proof text) RETURNS TABLE (status text, proposal uuid)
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

-- What the owner is shown after it: the change, and the whole list as it is now.
CREATE FUNCTION people_shown(p_proposal uuid, p_proof text) RETURNS TABLE (action text, person text, tools boolean, held boolean, owner text, list jsonb)
LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.action, a.person, a.tools, p.held, p.owner,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('person', l.person, 'tools', l.tools) ORDER BY l.person), '[]') FROM people l)
  FROM people_open(p_proposal) a CROSS JOIN people_policy p WHERE a.proof_hash = p_proof
$f$;

-- Makes the change, once, while the list is still the one it was proposed on. After a restore the owner can change the list too, and it stays held:
-- only confirming the whole list, exactly as shown, ends the hold, in the same transaction.
CREATE FUNCTION people_confirm(p_proposal uuid, p_proof text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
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

DO $layout$
DECLARE
  s text := current_schema();
  r text;
  t text;
  q text;
BEGIN
  FOREACH r IN ARRAY ARRAY['archie_gateway', 'archie_web', 'archie_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', r);
    END IF;
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', s, r);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', s, r);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', s, r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', s, r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', s, r);
  END LOOP;
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC', s);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT SELECT (id, claude_signed_in, login_expired_at, sandbox_id, deleting_at, time_zone) ON %I.%I TO %I', s, 'users', 'archie_gateway');
  EXECUTE format('GRANT SELECT (user_id, surface, workspace_id, external_user_id, created_at) ON %I.%I TO %I', s, 'identities', 'archie_gateway');
  EXECUTE format('GRANT SELECT (id, user_id, name, job, display_name, avatar_id, avatar_png, ready_at, created_at, deleted_at) ON %I.%I TO %I', s, 'bots', 'archie_gateway');
  EXECUTE format('GRANT SELECT (bot_id, user_id, app_id, bot_user_id, version, status, sync_profile, synced_name, synced_avatar) ON %I.%I TO %I', s, 'bot_discord_apps', 'archie_gateway');
  EXECUTE format('GRANT SELECT (dedupe_key, answer, user_id, created_at) ON %I.%I TO %I', s, 'surface_events', 'archie_gateway');
  EXECUTE format('GRANT SELECT (surface, workspace_id, channel_id, thread_id, user_id, bot_id, session_id) ON %I.%I TO %I', s, 'threads', 'archie_gateway');
  EXECUTE format('GRANT SELECT (id, user_id, bot_id, trigger_id, trigger_kind, reply_to, status, created_at, finished_at, claim_id, lease_until, wake_state) ON %I.%I TO %I', s, 'runs', 'archie_gateway');
  EXECUTE format('GRANT SELECT (user_id, surface, workspace_id, external_user_id, channel_id, app, verif) ON %I.%I TO %I', s, 'owner_dms', 'archie_gateway');
  EXECUTE format('GRANT SELECT (expires_at) ON %I.%I TO %I', s, 'connect_links', 'archie_gateway');
  EXECUTE format('GRANT SELECT (id, claim, session, resuming_ms) ON %I.%I TO %I', s, 'live_sessions', 'archie_gateway');
  EXECUTE format('GRANT SELECT (id, bot_id, kind, spec, enabled, next_run_at, created_at) ON %I.%I TO %I', s, 'triggers', 'archie_gateway');
  EXECUTE format('GRANT SELECT (user_id, request_id, result) ON %I.%I TO %I', s, 'wake_command_results', 'archie_gateway');
  EXECUTE format('GRANT SELECT (id, user_id, bot_id, status, text, fingerprint, created_at, decided_at) ON %I.%I TO %I', s, 'profile_facts', 'archie_gateway');
  EXECUTE format('GRANT SELECT (user_id, rev, removed_rev, saved_facts, saved_bytes) ON %I.%I TO %I', s, 'profiles', 'archie_gateway');
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'surface_events', 'archie_gateway');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'surface_events', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'surface_events')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'runs', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'runs', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'runs')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'chores', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'chores')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'threads', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'threads', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'threads')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'connect_links', 'archie_gateway');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'connect_links', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'connect_links')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'live_sessions', 'archie_gateway');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'live_sessions', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'live_sessions', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'live_sessions')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'owner_dms', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'owner_dms', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'owner_dms')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'triggers', 'archie_gateway');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'triggers', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'triggers', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'triggers')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'wake_command_results', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'wake_command_results', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'wake_command_results')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'profile_facts', 'archie_gateway');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'profile_facts', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'profile_facts', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'profile_facts')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'profiles', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'profiles', 'archie_gateway');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'profiles')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_gateway');
  END LOOP;
  EXECUTE format('GRANT UPDATE (%I) ON %I.%I TO %I', 'created_at', s, 'users', 'archie_gateway');
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, 'archie_web');
  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\_managed\_%' AND c.relname <> ALL (ARRAY['people', 'people_changes', 'people_policy', 'people_proposals']::text[]) LOOP
    EXECUTE format('GRANT SELECT ON %I.%I TO %I', s, t, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'bots', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'bots', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'bots')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'bot_connections', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'bot_connections', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'bot_connections', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'bot_connections')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'connections', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'connections', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'connections', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'connections')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'connection_secrets', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'connection_secrets', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'connection_secrets', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'connection_secrets')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'connect_links', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'connect_links', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'connect_links', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'connect_links')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'gateway_copy_ack', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'gateway_copy_ack', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'gateway_copy_ack', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'gateway_copy_ack')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'identities', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'identities', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'identities')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'oauth_states', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'oauth_states', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'oauth_states', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'oauth_states')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'users', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'users', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'users')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'web_sessions', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'web_sessions', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'web_sessions', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'web_sessions')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'triggers', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'triggers', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'triggers', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'triggers')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'background_run_days', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'background_run_days', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'background_run_days')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'runs', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'runs', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'runs')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'chores', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'chores', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'chores')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'wake_command_results', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'wake_command_results', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'wake_command_results')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'profiles', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'profiles', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'profiles')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'profile_facts', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'profile_facts', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'profile_facts', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'profile_facts')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'owner_dms', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'owner_dms', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'owner_dms')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'relay_grants', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'relay_grants', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'relay_grants', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'relay_grants')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'tool_approvals', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'tool_approvals', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'tool_approvals')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'machine_slots', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'machine_slots', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'machine_slots', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'machine_slots')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'run_launches', 'archie_web');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'run_launches', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'run_launches', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'run_launches')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'user_locks', 'archie_web');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'user_locks', 'archie_web');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'user_locks')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_web');
  END LOOP;
  IF to_regclass(format('%I.%I', s, 'connections_gen_seq')) IS NOT NULL THEN EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, 'connections_gen_seq', 'archie_web'); END IF;
  IF to_regclass(format('%I.%I', s, 'bot_connections_gen_seq')) IS NOT NULL THEN EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, 'bot_connections_gen_seq', 'archie_web'); END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, 'archie_worker');
  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\_managed\_%' AND c.relname <> ALL (ARRAY['web_sessions', 'oauth_states', 'people', 'people_changes', 'people_policy', 'people_proposals']::text[]) LOOP
    EXECUTE format('GRANT SELECT ON %I.%I TO %I', s, t, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'usage_events', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'usage_events')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'bots', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'bots', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'bots')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'runs', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'runs', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'runs')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'threads', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'surface_events', 'archie_worker');
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'connect_links', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'connect_links', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'connect_links')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'relay_grants', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'relay_grants', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'relay_grants', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'relay_grants')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'connection_secrets', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'connection_secrets', 'archie_worker');
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'machine_slots', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'machine_slots', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'machine_slots', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'machine_slots')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'run_launches', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'run_launches', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'run_launches')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'user_locks', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'user_locks', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'user_locks')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'triggers', 'archie_worker');
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'background_run_days', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'background_run_days', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'background_run_days')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'profile_facts', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'profile_facts', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'profile_facts', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'profile_facts')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'profiles', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'profiles', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'profiles')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'tool_approvals', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'tool_approvals', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'tool_approvals', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'tool_approvals')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'owner_dms', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'owner_dms', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'owner_dms')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'connections', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'connections', 'archie_worker');
  EXECUTE format('GRANT UPDATE (%I, %I, %I, %I, %I, %I, %I, %I, %I, %I, %I, %I, %I, %I) ON %I.%I TO %I', 'home_disk_id', 'profile_disk_id', 'sandbox_id', 'sandbox_image_id', 'claude_signed_in', 'login_expired_at', 'login_noticed_at', 'login_notice_retry_at', 'limited_until', 'limit_noticed_at', 'limit_notice_pending', 'limit_reset_known', 'background_resume_after', 'tools_revocation_attempted_at', s, 'users', 'archie_worker');
  EXECUTE format('GRANT UPDATE (%I, %I, %I, %I, %I, %I) ON %I.%I TO %I', 'status', 'attempts', 'waits', 'not_before', 'claim_id', 'lease_until', s, 'chores', 'archie_worker');
  IF to_regclass(format('%I.%I', s, 'connections_gen_seq')) IS NOT NULL THEN EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, 'connections_gen_seq', 'archie_worker'); END IF;
  IF to_regclass(format('%I.%I', s, 'bot_connections_gen_seq')) IS NOT NULL THEN EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, 'bot_connections_gen_seq', 'archie_worker'); END IF;
  EXECUTE format('ALTER FUNCTION %I.account_deletion_mark(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_mark(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_mark(uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_take(integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_take(integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_take(integer) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_renew(uuid, uuid, uuid, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_renew(uuid, uuid, uuid, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_renew(uuid, uuid, uuid, integer) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_release(uuid, uuid, uuid, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_release(uuid, uuid, uuid, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_release(uuid, uuid, uuid, text, integer) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_live(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_live(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_names(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_names(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_unlink(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_unlink(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_unlink(uuid, uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_close(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_close(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_close(uuid, uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_cleared(uuid, uuid, uuid, text[]) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_cleared(uuid, uuid, uuid, text[]) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_cleared(uuid, uuid, uuid, text[]) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.users_deletion_names() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.users_deletion_names() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_apps_drop(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_apps_drop(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_bot_unlink(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_bot_unlink(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_bot_unlink(uuid, uuid) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_bot_unlink(uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_secret_reserve(uuid, uuid, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secret_reserve(uuid, uuid, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secret_reserve(uuid, uuid, text, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_secret_reserve(uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secret_reserve(uuid, uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secret_reserve(uuid, uuid, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_secret_abandon(uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secret_abandon(uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secret_abandon(uuid, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_secrets_close(uuid, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secrets_close(uuid, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secrets_close(uuid, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_secrets_close_user(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secrets_close_user(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_secrets_finish(uuid, text[]) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secrets_finish(uuid, text[]) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secrets_finish(uuid, text[]) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_app_sync_profile(uuid, uuid, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_sync_profile(uuid, uuid, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_sync_profile(uuid, uuid, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_app_mark_broken(uuid, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_mark_broken(uuid, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_mark_broken(uuid, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_mark_told(uuid, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_mark_told(uuid, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_mark_told(uuid, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_synced_avatar(uuid, integer, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_synced_avatar(uuid, integer, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_synced_avatar(uuid, integer, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_synced_name(uuid, integer, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_synced_name(uuid, integer, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_synced_name(uuid, integer, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_sync_note(uuid, integer, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_sync_note(uuid, integer, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_sync_note(uuid, integer, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.tool_approval_press(uuid, uuid, boolean, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_press(uuid, uuid, boolean, text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_press(uuid, uuid, boolean, text, text, text, text, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.people_may(text, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_may(text, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_may(text, boolean) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.people_propose(text, text, text, text, text, text, boolean, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_propose(text, text, text, text, text, text, boolean, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_propose(text, text, text, text, text, text, boolean, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.people_open(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_open(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.people_start(uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_start(uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_start(uuid, text) TO %I', s, 'archie_web');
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
$layout$;
