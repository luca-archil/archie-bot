-- Scoped runtime database logins, phase A (notes/plan/scoped-runtime-logins.md): the three group roles, their table-level rights, and the
-- typed routines that write the Discord own-app tables. After the one column below, this file is runtimeRoutinesSql() then runtimeLayoutSql() from packages/db/src/runtime.js;
-- a test keeps them equal. No login is created here: the deploy does that.

-- The generation a reservation saw on record (none: the bot had no app). discord_app_attach replaces that one and no other.
ALTER TABLE discord_secrets ADD COLUMN replaces integer;

-- Unlinks. The owner's row is locked first: discord_secret_reserve takes a share lock on it, so a reservation is either on record
-- here already or made after this unlink, and sees it. A save still under way for the bot is over too: its reservation is abandoned
-- (this waits for an attach that holds it, whose row is then unlinked below), so nothing reserved before an unlink can attach after
-- it, even once the app row is deleted. An attach only takes a key share on the owner, so the two cannot wait for each other.
CREATE FUNCTION discord_apps_drop(p_user uuid, p_bot uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
  UPDATE discord_secrets SET state = 'abandoned' WHERE user_id = p_user AND state = 'pending'
    AND (p_bot IS NULL OR starts_with(ref, 'discord/' || p_user || '/' || p_bot || '/'));
  PERFORM 1 FROM bot_discord_apps WHERE user_id = p_user AND (p_bot IS NULL OR bot_id = p_bot) FOR UPDATE;
  UPDATE discord_secrets s SET state = 'retired' FROM bot_discord_apps b
   WHERE b.user_id = p_user AND (p_bot IS NULL OR b.bot_id = p_bot) AND b.status <> 'disabled' AND s.state = 'active' AND s.user_id = p_user
     AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version;
  UPDATE bot_discord_apps SET status = 'disabled', version = nextval('discord_app_generation'), updated_at = now()
   WHERE user_id = p_user AND ((p_bot IS NULL AND status <> 'disabled') OR bot_id = p_bot);
END
$f$;

-- The database allocates the generation and binds the reservation: the name is built here from the owner, bot, app and the generation
-- taken here, the owner and bot must exist and belong together, and the generation on record now (none: no app yet) is kept with the
-- reservation, for attach to check. No row comes back when the owner is going or the bot is not theirs.
CREATE FUNCTION discord_secret_reserve(p_user uuid, p_bot uuid, p_app text) RETURNS TABLE (gen integer, ref text)
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE g integer; r text; w integer;
BEGIN
  PERFORM 1 FROM bots b JOIN users u ON u.id = b.user_id
   WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL FOR SHARE OF u;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT a.version INTO w FROM bot_discord_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user;
  g := nextval('discord_app_generation');
  r := 'discord/' || p_user || '/' || p_bot || '/' || p_app || '/' || g;
  INSERT INTO discord_secrets (ref, user_id, state, replaces) VALUES (r, p_user, 'pending', w);
  RETURN QUERY SELECT g, r;
END
$f$;

CREATE FUNCTION discord_secret_abandon(p_user uuid, p_ref text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets SET state = 'abandoned' WHERE ref = p_ref AND user_id = p_user AND state = 'pending';
$f$;

CREATE FUNCTION discord_secrets_close(p_user uuid, p_pending_ms integer) RETURNS TABLE (ref text, user_id uuid) LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets s SET closed = true WHERE (p_user IS NULL OR s.user_id = p_user)
    AND NOT EXISTS (SELECT 1 FROM bot_discord_apps b WHERE b.status <> 'disabled' AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version)
    AND (s.state IN ('abandoned', 'retired') OR (s.state = 'pending' AND s.created_at < now() - p_pending_ms * interval '1 millisecond')
      OR (s.state = 'active' AND s.created_at < now() - interval '1 day'))
    RETURNING s.ref, s.user_id;
$f$;

CREATE FUNCTION discord_secrets_close_user(p_user uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets SET closed = true WHERE user_id = p_user;
$f$;

-- Deletes only names that are already closed (and, given an owner, only that owner's), and disabled apps.
CREATE FUNCTION discord_secrets_finish(p_user uuid, p_refs text[]) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  WITH gone AS (DELETE FROM discord_secrets WHERE ref = ANY (p_refs) AND closed AND (p_user IS NULL OR user_id = p_user) RETURNING 1)
  DELETE FROM bot_discord_apps WHERE status = 'disabled' AND (p_user IS NULL OR user_id = p_user);
$f$;

-- The name of the new token is derived here from the owner, bot, app and generation (it must be the pending, open name that
-- discord_secret_reserve made for this owner). The generation it may replace is the one kept with that reservation, and the name it
-- replaces is derived from the row being replaced: the caller passes neither.
CREATE FUNCTION discord_app_attach(p_bot uuid, p_user uuid, p_app_id text, p_bot_user_id text, p_name text, p_public boolean,
  p_gen integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  n integer;
  seen integer;
  new_ref text := 'discord/' || p_user || '/' || p_bot || '/' || p_app_id || '/' || p_gen;
BEGIN
  SELECT s.replaces INTO seen FROM discord_secrets s WHERE s.ref = new_ref AND s.user_id = p_user AND s.state = 'pending' AND NOT s.closed FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF seen IS NOT NULL THEN
    WITH prev AS (SELECT 'discord/' || user_id || '/' || bot_id || '/' || app_id || '/' || version AS ref FROM bot_discord_apps
          WHERE bot_id = p_bot AND user_id = p_user AND version = seen),
      done AS (UPDATE bot_discord_apps SET app_id = p_app_id, bot_user_id = p_bot_user_id, app_name = p_name, is_public = p_public, status = 'ok', told = false, sync_note = NULL,
          sync_profile = CASE WHEN app_id = p_app_id AND status <> 'disabled' THEN sync_profile ELSE false END,
          synced_name = CASE WHEN app_id = p_app_id THEN synced_name END, synced_avatar = CASE WHEN app_id = p_app_id THEN synced_avatar END,
          version = p_gen, updated_at = now() WHERE bot_id = p_bot AND user_id = p_user AND version = seen AND p_gen > seen
          AND EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleting_at IS NULL) RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user AND EXISTS (SELECT 1 FROM done)),
      old AS (UPDATE discord_secrets SET state = 'retired' WHERE user_id = p_user AND ref = (SELECT ref FROM prev) AND ref <> new_ref AND EXISTS (SELECT 1 FROM done) RETURNING 1)
    SELECT count(*)::int INTO n FROM done;
  ELSE
    WITH done AS (INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, is_public, version)
          SELECT b.id, b.user_id, p_app_id, p_bot_user_id, p_name, p_public, p_gen FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL
          ON CONFLICT (bot_id) DO NOTHING RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user AND EXISTS (SELECT 1 FROM done))
    SELECT count(*)::int INTO n FROM done;
  END IF;
  RETURN n;
END
$f$;

CREATE FUNCTION discord_app_sync_profile(p_user uuid, p_bot uuid, p_on boolean) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE bot_discord_apps SET sync_profile = p_on, sync_note = NULL, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND status <> 'disabled' RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;

-- What the gateway reports about an app it runs, each only for the generation it was running (an unlink or a new token moves it on).
CREATE FUNCTION discord_app_mark_broken(p_bot uuid, p_gen integer) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET status = 'broken', updated_at = now() WHERE bot_id = p_bot AND version = p_gen AND status = 'ok' RETURNING user_id;
$f$;

CREATE FUNCTION discord_app_mark_told(p_bot uuid, p_gen integer) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET told = true WHERE bot_id = p_bot AND version = p_gen AND NOT told RETURNING user_id;
$f$;

CREATE FUNCTION discord_app_synced_avatar(p_bot uuid, p_gen integer, p_value text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET synced_avatar = p_value WHERE bot_id = p_bot AND version = p_gen;
$f$;

CREATE FUNCTION discord_app_synced_name(p_bot uuid, p_gen integer, p_value text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET synced_name = p_value WHERE bot_id = p_bot AND version = p_gen;
$f$;

CREATE FUNCTION discord_app_sync_note(p_bot uuid, p_gen integer, p_note text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET sync_note = p_note WHERE bot_id = p_bot AND version = p_gen;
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
  END LOOP;
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, 'archie_gateway');
  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\_managed\_%' AND c.relname <> ALL (ARRAY['connection_secrets', 'discord_secrets', 'gateway_copy_ack', 'web_sessions', 'oauth_states']::text[]) LOOP
    EXECUTE format('GRANT SELECT ON %I.%I TO %I', s, t, 'archie_gateway');
  END LOOP;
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
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'tool_approvals', 'archie_gateway');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'relay_grants', 'archie_gateway');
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
  EXECUTE format('GRANT DELETE ON %I.%I TO %I', s, 'users', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'users', 'archie_worker');
  EXECUTE format('GRANT INSERT ON %I.%I TO %I', s, 'bots', 'archie_worker');
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'bots', 'archie_worker');
  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, 'bots')::regclass AND d.deptype IN ('a', 'i') LOOP
    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, 'archie_worker');
  END LOOP;
  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, 'chores', 'archie_worker');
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
  IF to_regclass(format('%I.%I', s, 'connections_gen_seq')) IS NOT NULL THEN EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, 'connections_gen_seq', 'archie_worker'); END IF;
  IF to_regclass(format('%I.%I', s, 'bot_connections_gen_seq')) IS NOT NULL THEN EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, 'bot_connections_gen_seq', 'archie_worker'); END IF;
  EXECUTE format('ALTER FUNCTION %I.discord_apps_drop(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_apps_drop(uuid, uuid) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_apps_drop(uuid, uuid) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_apps_drop(uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_secret_reserve(uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secret_reserve(uuid, uuid, text) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secret_reserve(uuid, uuid, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_secret_abandon(uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secret_abandon(uuid, text) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secret_abandon(uuid, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_secrets_close(uuid, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secrets_close(uuid, integer) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secrets_close(uuid, integer) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secrets_close(uuid, integer) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_secrets_close_user(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secrets_close_user(uuid) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secrets_close_user(uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_secrets_finish(uuid, text[]) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secrets_finish(uuid, text[]) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secrets_finish(uuid, text[]) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secrets_finish(uuid, text[]) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_app_sync_profile(uuid, uuid, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_sync_profile(uuid, uuid, boolean) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_sync_profile(uuid, uuid, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_app_mark_broken(uuid, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_mark_broken(uuid, integer) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_mark_broken(uuid, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_mark_told(uuid, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_mark_told(uuid, integer) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_mark_told(uuid, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_synced_avatar(uuid, integer, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_synced_avatar(uuid, integer, text) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_synced_avatar(uuid, integer, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_synced_name(uuid, integer, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_synced_name(uuid, integer, text) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_synced_name(uuid, integer, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.discord_app_sync_note(uuid, integer, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_sync_note(uuid, integer, text) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_sync_note(uuid, integer, text) TO %I', s, 'archie_gateway');
END
$layout$;
