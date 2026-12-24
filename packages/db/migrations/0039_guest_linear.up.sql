-- Linear for somebody other than the owner: the grants and approvals of the tool relay can now be for one message of theirs (guest_messages)
-- instead of a run. Always exactly one of the two. guest_tools_rev: as it was when the grant was made, so turning the tool off ends it for good.
ALTER TABLE bots DROP CONSTRAINT bots_guest_tools_check,
  ADD CONSTRAINT bots_guest_tools_check CHECK (guest_tools <@ ARRAY['web_search', 'linear'] AND array_position(guest_tools, NULL) IS NULL);
ALTER TABLE relay_grants ALTER COLUMN run_id DROP NOT NULL, ADD COLUMN guest_id uuid REFERENCES guest_messages (id) ON DELETE CASCADE, ADD COLUMN guest_tools_rev integer,
  ADD CONSTRAINT relay_grants_for_one CHECK (num_nonnulls(run_id, guest_id) = 1 AND (guest_id IS NULL) = (guest_tools_rev IS NULL));
ALTER TABLE tool_approvals ALTER COLUMN run_id DROP NOT NULL, ADD COLUMN guest_id uuid REFERENCES guest_messages (id) ON DELETE CASCADE,
  ADD CONSTRAINT tool_approvals_for_one CHECK (num_nonnulls(run_id, guest_id) = 1);
CREATE UNIQUE INDEX relay_grants_guest_live_idx ON relay_grants (guest_id, connection_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX tool_approvals_one_pending_guest_idx ON tool_approvals (guest_id) WHERE status = 'pending';

-- As in 0019. Without a run it is for the message the grant was made for.
CREATE OR REPLACE FUNCTION ask_tool_approval(p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_grant uuid, p_tool text, p_args text,
                                  p_digest text, p_wait_ms integer, p_shown text, p_max_user integer, p_max_bot integer)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE made uuid; guest uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0));
  IF p_run IS NULL THEN SELECT guest_id INTO guest FROM relay_grants WHERE id = p_grant AND user_id = p_user AND bot_id = p_bot; END IF;
  IF (SELECT count(*) FROM tool_approvals WHERE user_id = p_user AND status = 'pending') >= p_max_user THEN RETURN NULL; END IF;
  IF (SELECT count(*) FROM tool_approvals WHERE bot_id = p_bot AND status = 'pending') >= p_max_bot THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM tool_approvals WHERE (run_id = p_run OR guest_id = guest) AND status = 'pending') THEN RETURN NULL; END IF;
  INSERT INTO tool_approvals (user_id, bot_id, run_id, guest_id, connection_id, grant_id, tool, args_json, digest, expires_at, shown)
    VALUES (p_user, p_bot, p_run, guest, p_conn, p_grant, p_tool, p_args, p_digest, now() + p_wait_ms * interval '1 millisecond', p_shown::jsonb)
    RETURNING id INTO made;
  RETURN made;
END $$;

-- Is the message this grant was made for still being answered under the same claim, and has its owner let others talk to the bot, and use this tool
-- through it, without a break since? The relay runs in the web service, which has no right on guest_messages: it gets yes or no.
CREATE FUNCTION guest_grant_live(p_grant uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM relay_grants g
    JOIN guest_messages m ON m.id = g.guest_id AND m.user_id = g.user_id AND m.bot_id = g.bot_id AND m.status = 'running' AND m.claim_id = g.claim_id AND m.lease_until > now()
    JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL AND b.guest_tools_rev = g.guest_tools_rev
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id
    WHERE g.id = p_grant AND ((c.host = 'mcp.linear.app' AND 'linear' = ANY (b.guest_tools)))
      AND CASE WHEN m.reply_to->>'via' LIKE 'slack:%' THEN EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = m.bot_id AND a.user_id = m.user_id AND a.version = m.gen AND a.status = 'ok' AND a.channels AND a.guests AND a.guests_rev = m.guests_rev)
        ELSE EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = m.bot_id AND a.user_id = m.user_id AND a.version = m.gen AND a.status = 'ok' AND a.guests AND a.guests_rev = m.guests_rev) END);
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
  EXECUTE format('GRANT SELECT (bot_id, user_id, app_id, bot_user_id, version, status, sync_profile, synced_name, synced_avatar, guests, guests_rev, joins, joins_rev) ON %I.%I TO %I', s, 'bot_discord_apps', 'archie_gateway');
  EXECUTE format('GRANT SELECT (bot_id, user_id, app_id, team_id, bot_user_id, version, status, channels, guests, guests_rev, joins, joins_rev) ON %I.%I TO %I', s, 'bot_slack_apps', 'archie_gateway');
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
  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\_managed\_%' AND c.relname <> ALL (ARRAY['guest_messages', 'join_looks', 'people', 'people_changes', 'people_policy', 'people_proposals']::text[]) LOOP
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
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'guest_messages', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'guest_messages', 'archie_worker');
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'join_looks', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'join_looks', 'archie_worker');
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
  EXECUTE format('ALTER FUNCTION %I.discord_app_guests(uuid, uuid, integer, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_guests(uuid, uuid, integer, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_guests(uuid, uuid, integer, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_guest_admit(uuid, integer, integer, text, text, jsonb, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_guest_admit(uuid, integer, integer, text, text, jsonb, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_guest_admit(uuid, integer, integer, text, text, jsonb, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_joins(uuid, uuid, integer, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_joins(uuid, uuid, integer, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_joins(uuid, uuid, integer, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_join_look(uuid, integer, integer, text, jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_join_look(uuid, integer, integer, text, jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_join_look(uuid, integer, integer, text, jsonb) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_level(uuid, uuid, integer, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_level(uuid, uuid, integer, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_level(uuid, uuid, integer, text, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.bot_quiet(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_quiet(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_quiet(uuid, uuid) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.guest_grant_live(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.guest_grant_live(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.guest_grant_live(uuid) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.guest_grant_live(uuid) TO %I', s, 'archie_worker');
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
  EXECUTE format('ALTER FUNCTION %I.slack_apps_drop(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_apps_drop(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.slack_bot_unlink(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_bot_unlink(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_bot_unlink(uuid, uuid) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_bot_unlink(uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.slack_secret_reserve(uuid, uuid, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_secret_reserve(uuid, uuid, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_secret_reserve(uuid, uuid, text, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.slack_app_attach(uuid, uuid, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_app_attach(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_app_attach(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.slack_app_mark_broken(uuid, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_app_mark_broken(uuid, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_app_mark_broken(uuid, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.slack_app_channels(uuid, uuid, integer, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_app_channels(uuid, uuid, integer, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_app_channels(uuid, uuid, integer, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.slack_app_guests(uuid, uuid, integer, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_app_guests(uuid, uuid, integer, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_app_guests(uuid, uuid, integer, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.slack_guest_admit(uuid, integer, integer, text, text, jsonb, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_guest_admit(uuid, integer, integer, text, text, jsonb, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_guest_admit(uuid, integer, integer, text, text, jsonb, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.slack_app_joins(uuid, uuid, integer, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_app_joins(uuid, uuid, integer, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_app_joins(uuid, uuid, integer, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.slack_join_look(uuid, integer, integer, text, jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_join_look(uuid, integer, integer, text, jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_join_look(uuid, integer, integer, text, jsonb) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.slack_app_level(uuid, uuid, integer, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_app_level(uuid, uuid, integer, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_app_level(uuid, uuid, integer, text, text) TO %I', s, 'archie_web');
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
