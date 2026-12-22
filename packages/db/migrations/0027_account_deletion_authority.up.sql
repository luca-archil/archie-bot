-- The worker can no longer delete an account by itself. It had DELETE on users, which went past the deletion's claim and the order in which
-- machines, vault entries and the gateway's copy of the Discord tokens are dealt with. Now one routine removes an account, and it checks all
-- of that in the same transaction; the worker writes users and chores by named column only, so it cannot make up a deletion either.
-- The routines the image before this one calls stay (a failed update goes back to it, with the admin login).
-- The routines and the layout are built by packages/db/src/runtime.js (a test keeps them equal).
-- True only for the worker that holds the deletion now: this chore, of kind delete_user, for this account, running under this claim, its
-- lease not over, and the account marked for deletion (only confirm_account_deletion marks it, together with the chore). Both rows stay
-- locked to the end of the caller's transaction, and the lease is read after the locks were waited for.
CREATE FUNCTION account_deletion_live(p_user uuid, p_chore uuid, p_claim uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE job chores%ROWTYPE; going timestamptz;
BEGIN
  SELECT * INTO job FROM chores WHERE id = p_chore FOR UPDATE;
  SELECT deleting_at INTO going FROM users WHERE id = p_user FOR NO KEY UPDATE;
  RETURN coalesce(job.user_id = p_user AND job.kind = 'delete_user' AND job.status = 'running' AND job.claim_id = p_claim
    AND job.lease_until > clock_timestamp() AND going IS NOT NULL, false);
END
$f$;

-- Every own Discord app of the account is unlinked. False: the claim is not live, and nothing changed.
CREATE FUNCTION account_deletion_unlink(p_user uuid, p_chore uuid, p_claim uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN false; END IF;
  PERFORM discord_apps_drop(p_user, NULL);
  RETURN true;
END
$f$;

-- Every Discord token name of the account is closed, so none is written after it was deleted. False: as above.
CREATE FUNCTION account_deletion_close(p_user uuid, p_chore uuid, p_claim uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN false; END IF;
  UPDATE discord_secrets SET closed = true WHERE user_id = p_user;
  RETURN true;
END
$f$;

-- Removes the account, and only that one. Anything else than 'gone' removed nothing and says what is in the way: 'not_live' (the claim),
-- 'resources' (a machine, disk, launch or change on record), 'secrets' (a vault name still open, or a Discord app still linked),
-- 'copy' (a run of the web program may still have its Discord tokens in the gateway's copy).
CREATE FUNCTION account_deletion_finish(p_user uuid, p_chore uuid, p_claim uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN 'not_live'; END IF;
  IF EXISTS (SELECT 1 FROM users u WHERE u.id = p_user AND (u.sandbox_id IS NOT NULL OR u.profile_disk_id IS NOT NULL OR u.home_disk_id IS NOT NULL))
    OR EXISTS (SELECT 1 FROM bots b WHERE b.user_id = p_user AND b.disk_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM run_launches r WHERE r.user_id = p_user)
    OR EXISTS (SELECT 1 FROM user_locks l WHERE l.user_id = p_user AND (l.busy_id IS NOT NULL OR l.change_until > clock_timestamp()
      OR EXISTS (SELECT 1 FROM jsonb_each(l.runs) r WHERE (r.value)::numeric > extract(epoch FROM clock_timestamp()) * 1000)))
  THEN RETURN 'resources'; END IF;
  IF EXISTS (SELECT 1 FROM connection_secrets s WHERE s.user_id = p_user AND NOT s.closed)
    OR EXISTS (SELECT 1 FROM discord_secrets s WHERE s.user_id = p_user AND NOT s.closed)
    OR EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.user_id = p_user AND a.status <> 'disabled')
  THEN RETURN 'secrets'; END IF;
  IF EXISTS (SELECT 1 FROM gateway_copy_ack g WHERE p_user = ANY (g.holds)) THEN RETURN 'copy'; END IF;
  DELETE FROM connect_links l USING identities i
    WHERE i.user_id = p_user AND (l.surface, l.workspace_id, l.external_user_id) = (i.surface, i.workspace_id, i.external_user_id);
  DELETE FROM users WHERE id = p_user;
  RETURN 'gone';
END
$f$;

-- One bot's own app, for a bot the worker deletes. Without a bot it does nothing: an account's apps go through account_deletion_unlink.
CREATE FUNCTION discord_bot_unlink(p_user uuid, p_bot uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT discord_apps_drop(p_user, p_bot) WHERE p_bot IS NOT NULL;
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
  EXECUTE format('ALTER FUNCTION %I.account_deletion_live(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_live(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_unlink(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_unlink(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_unlink(uuid, uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_close(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_close(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_close(uuid, uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_apps_drop(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_apps_drop(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_apps_drop(uuid, uuid) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_bot_unlink(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_bot_unlink(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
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
END
$layout$;
