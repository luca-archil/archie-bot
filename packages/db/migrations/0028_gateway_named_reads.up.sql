-- The gateway reads named tables and columns only. Until now it could read every table but five, so a new one was readable at once.
-- The layout below first takes every right from the three roles, which ends the earlier wide reads, and then gives what is listed. The gateway
-- also has no right on tool_approvals or relay_grants any more: a press on a card goes through tool_approval_press. Both are
-- built by packages/db/src/runtime.js (a test keeps them equal). An older image puts its own layout back when it starts.

-- A press on a tool card, in one call. It counts only from the owner, on the message, service, workspace and person the card was sent
-- to, while that is still their recorded direct message, and while the approval is pending and in time. made: this press decided. Otherwise
-- what the approval came to, for the same person on the same card; no row for anybody else. Never the call, its text or its grant.
CREATE FUNCTION tool_approval_press(p_user uuid, p_approval uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, outcome text, made boolean) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  RETURN QUERY UPDATE tool_approvals a SET status = CASE WHEN p_yes THEN 'approved' ELSE 'declined' END, decided_at = now()
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
    RETURNING a.status, NULL::text, true;
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT CASE WHEN a.status = 'approved' AND a.expires_at < now() THEN 'expired' ELSE a.status END, a.outcome, false FROM tool_approvals a
    WHERE a.id = p_approval AND a.user_id = p_user AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message;
END
$f$;

-- As it was in 0006, but it names the columns it takes: whole rows would need a right on every column, those to come too.
CREATE OR REPLACE FUNCTION change_wake_trigger(
  owner_id uuid, request_key text, action text, wake_kind text, target_id uuid,
  next_due timestamptz, expected_due timestamptz, wake_spec jsonb, created timestamptz
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  selected record;
  answer jsonb;
  cancelled integer;
BEGIN
  IF request_key IS NOT NULL THEN
    INSERT INTO wake_command_results (user_id, request_id) VALUES (owner_id, request_key)
      ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      RETURN (SELECT result FROM wake_command_results WHERE user_id = owner_id AND request_id = request_key);
    END IF;
  END IF;

  IF action = 'add' THEN
    INSERT INTO triggers (bot_id, kind, spec, next_run_at, created_at)
      SELECT b.id, wake_kind, wake_spec, next_due, created
      FROM bots b WHERE b.id = target_id AND b.user_id = owner_id AND b.deleted_at IS NULL
      RETURNING id, bot_id, kind, spec, enabled, next_run_at INTO selected;
  ELSE
    SELECT t.id, t.bot_id, t.kind, t.spec, t.enabled, t.next_run_at INTO selected FROM triggers t JOIN bots b ON b.id = t.bot_id
      WHERE t.id = target_id AND t.kind = wake_kind AND b.user_id = owner_id AND b.deleted_at IS NULL
      FOR UPDATE OF t;
    IF FOUND THEN
      IF action IN ('pause', 'delete') THEN
        WITH affected AS (
          UPDATE runs SET wake_state = 'cancelled',
            status = CASE WHEN wake_state = 'dispatched' THEN status ELSE 'cancelled' END,
            finished_at = CASE WHEN wake_state = 'dispatched' THEN finished_at ELSE now() END,
            claim_id = CASE WHEN wake_state = 'dispatched' THEN claim_id END,
            lease_until = CASE WHEN wake_state = 'dispatched' THEN lease_until END
            WHERE trigger_id = selected.id AND status IN ('queued', 'running') AND wake_state IS DISTINCT FROM 'cancelled'
            RETURNING status
        )
        SELECT count(*) INTO cancelled FROM affected WHERE status = 'cancelled';
        IF action = 'delete' THEN
          DELETE FROM triggers WHERE id = selected.id;
        ELSE
          UPDATE triggers SET enabled = false, watch_claim = NULL,
            next_run_at = CASE WHEN selected.kind = 'task' AND cancelled > 0 AND selected.next_run_at IS NULL
              THEN (selected.spec->>'due')::timestamptz ELSE selected.next_run_at END
            WHERE id = selected.id RETURNING id, bot_id, kind, spec, enabled, next_run_at INTO selected;
        END IF;
      ELSIF action = 'resume' AND NOT selected.enabled THEN
        IF selected.kind = 'task' AND selected.next_run_at IS NULL THEN
          answer := jsonb_build_object('error', 'task_fired');
        ELSIF next_due IS NOT NULL AND selected.next_run_at IS NOT DISTINCT FROM expected_due THEN
          UPDATE triggers SET enabled = true, next_run_at = next_due
            WHERE id = selected.id RETURNING id, bot_id, kind, spec, enabled, next_run_at INTO selected;
        ELSE
          selected.id := NULL;
        END IF;
      END IF;
    END IF;
  END IF;

  IF answer IS NULL AND selected.id IS NOT NULL THEN
    answer := jsonb_build_object('id', selected.id, 'botId', selected.bot_id, 'kind', selected.kind,
      'spec', selected.spec, 'enabled', selected.enabled, 'nextRunAt', selected.next_run_at);
  END IF;
  IF request_key IS NOT NULL THEN
    UPDATE wake_command_results SET result = CASE WHEN answer ? 'id' THEN jsonb_build_object('id', answer->'id') ELSE answer END
      WHERE user_id = owner_id AND request_id = request_key;
  END IF;
  RETURN answer;
END;
$$;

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
  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\_managed\_%' AND c.relname <> ALL (ARRAY[]::text[]) LOOP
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
  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\_managed\_%' AND c.relname <> ALL (ARRAY['web_sessions', 'oauth_states']::text[]) LOOP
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
END
$layout$;
