-- Does this bot's own app in that service work? If so it stays as it is until the transaction that asks is over: unlinking it, or finding it broken, waits for that.
-- A yes or no and nothing else, and only for the bot of this user.
CREATE FUNCTION bot_own_app_hold(p_user uuid, p_bot uuid, p_service text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF p_service = 'slack' THEN PERFORM 1 FROM bot_slack_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user AND a.status = 'ok' FOR SHARE;
  ELSIF p_service = 'discord' THEN PERFORM 1 FROM bot_discord_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user AND a.status = 'ok' FOR SHARE;
  ELSE RETURN false;
  END IF;
  RETURN FOUND;
END
$f$;
-- The tools somebody has connected, and whether this bot of theirs has each one on. ready: which of the well-known ones that need no key it is. extra: is there
-- a ? in the address. approved: turned on while every call goes through the relay (0048). gen and access: they change with its key, and with its being turned on
-- or off (0019, 0020). Null for a bot that is not theirs.
CREATE OR REPLACE FUNCTION bot_tools(p_user uuid, p_bot uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'host', c.host, 'ready', k.name, 'extra', strpos(c.url, '?') > 0, 'status', c.status,
      'on', bc.connection_id IS NOT NULL, 'approved', coalesce(bc.with_approval, false), 'gen', c.conn_gen, 'access', bc.access_gen) ORDER BY c.name, c.id)
    FROM connections c LEFT JOIN bot_connections bc ON bc.connection_id = c.id AND bc.bot_id = b.id
    LEFT JOIN (VALUES ('weather', 'https://weather.archie-look-up/', true), ('wikipedia', 'https://wikipedia.archie-look-up/', true), ('books', 'https://books.archie-look-up/', true), ('films', 'https://films.archie-look-up/', true), ('tv', 'https://tv.archie-look-up/', true), ('currency', 'https://currency.archie-look-up/', true), ('pages', 'https://pages.archie-look-up/', true), ('discord', 'https://discord.archie-look-up/', true), ('slack', 'https://slack.archie-look-up/', true), ('kiwi', 'https://mcp.kiwi.com/', false), ('trivago', 'https://mcp.trivago.com/mcp', false)) k (name, url, look_up) ON k.url = c.url AND c.auth = 'none'
    WHERE c.user_id = b.user_id AND c.provider LIKE 'mcp:%'), '[]')
  FROM bots b JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL
  WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL;
$f$;
-- Turns them on and off as that form was sent, all or none, and writes what the owner's page writes (packages/connectors/src/connections.js: save, allow). p_relay: does
-- every call go through the relay. p_changes: [{ id, gen, access, on }], where gen and access are what the form showed, or [{ add }], the name of a well-known tool that
-- needs no key, to connect and turn on. done, or changed (one is not as the form showed it), full (no room for another) or gone, and then nothing is.
CREATE OR REPLACE FUNCTION bot_tools_set(p_user uuid, p_bot uuid, p_relay boolean, p_changes jsonb) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a jsonb; v_known record; t record; v_id uuid; v_access bigint; v_url text; v_its jsonb;
BEGIN
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  -- Before the bot, in the order bot_switches_set takes them.
  v_its := jsonb_build_object('https://slack.archie-look-up/', bot_own_app_hold(p_user, p_bot, 'slack'), 'https://discord.archie-look-up/', bot_own_app_hold(p_user, p_bot, 'discord'));
  PERFORM 1 FROM bots b WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  FOR a IN SELECT * FROM jsonb_array_elements(p_changes) LOOP
    IF a ? 'add' THEN
      SELECT * INTO v_known FROM (VALUES ('weather', 'https://weather.archie-look-up/', true), ('wikipedia', 'https://wikipedia.archie-look-up/', true), ('books', 'https://books.archie-look-up/', true), ('films', 'https://films.archie-look-up/', true), ('tv', 'https://tv.archie-look-up/', true), ('currency', 'https://currency.archie-look-up/', true), ('pages', 'https://pages.archie-look-up/', true), ('discord', 'https://discord.archie-look-up/', true), ('slack', 'https://slack.archie-look-up/', true), ('kiwi', 'https://mcp.kiwi.com/', false), ('trivago', 'https://mcp.trivago.com/mcp', false)) k (name, url, look_up) WHERE k.name = a->>'add';
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      IF NOT v_known.look_up AND (SELECT count(*) FROM connections c WHERE c.user_id = p_user AND c.provider LIKE 'mcp:%'
          AND c.url NOT IN ('https://weather.archie-look-up/', 'https://wikipedia.archie-look-up/', 'https://books.archie-look-up/', 'https://films.archie-look-up/', 'https://tv.archie-look-up/', 'https://currency.archie-look-up/', 'https://pages.archie-look-up/', 'https://discord.archie-look-up/', 'https://slack.archie-look-up/')) >= 8 THEN
        RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'full';
      END IF;
      INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES (p_user, 'mcp:' || v_known.name, v_known.name, v_known.url, split_part(v_known.url, '/', 3), 'none', 'active')
        ON CONFLICT DO NOTHING RETURNING id INTO v_id;
      IF v_id IS NULL THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      v_url := v_known.url;
    ELSE
      SELECT c.id, c.url, c.status, c.conn_gen INTO t FROM connections c WHERE c.id = (a->>'id')::uuid AND c.user_id = p_user AND c.provider LIKE 'mcp:%' FOR UPDATE;
      IF NOT FOUND OR t.status <> 'active' OR t.conn_gen IS DISTINCT FROM (a->>'gen')::bigint THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      v_id := t.id;
      v_url := t.url;
      v_access := (SELECT bc.access_gen FROM bot_connections bc WHERE bc.bot_id = p_bot AND bc.connection_id = v_id);
      IF v_access IS DISTINCT FROM (a->>'access')::bigint OR ((a->>'on')::boolean AND p_relay AND strpos(t.url, '?') > 0) THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      IF NOT (a->>'on')::boolean THEN
        DELETE FROM bot_connections bc WHERE bc.user_id = p_user AND bc.bot_id = p_bot AND bc.connection_id = v_id;
        UPDATE connections c SET taken_off_at = clock_timestamp() WHERE c.id = v_id;
        CONTINUE;
      END IF;
    END IF;
    IF NOT (v_its->>v_url)::boolean THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
    UPDATE bots b SET had_tools = true WHERE b.id = p_bot AND NOT b.had_tools;
    INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES (p_user, p_bot, v_id, p_relay)
      ON CONFLICT (bot_id, connection_id) DO UPDATE SET with_approval = true WHERE EXCLUDED.with_approval AND NOT bot_connections.with_approval;
  END LOOP;
  RETURN 'done';
EXCEPTION WHEN SQLSTATE 'AR409' THEN RETURN SQLERRM;
END
$f$;
-- 1: the app is on. 0: something changed since the reservation, and nothing was done. The workspace must be one the owner is linked in: only
-- there can the bot tell who its owner is.
CREATE OR REPLACE FUNCTION slack_app_attach(p_bot uuid, p_user uuid, p_app_id text, p_team text, p_bot_user_id text, p_name text, p_gen integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  n integer;
  seen integer;
  began integer;
  old_ref text;
  new_ref text := 'slack/' || p_user || '/' || p_bot || '/' || p_app_id || '/' || p_gen;
BEGIN
  SELECT s.replaces, s.unlinks INTO seen, began FROM discord_secrets s WHERE s.ref = new_ref AND s.user_id = p_user AND s.state = 'pending' AND NOT s.closed FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM slack_unlinks c WHERE c.bot_id = p_bot AND c.n = began FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  -- The owner, the app, the bot: the order in which whatever turns something on for the bot takes them, so that neither waits for the other.
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM bot_slack_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user FOR UPDATE;
  PERFORM 1 FROM bots b JOIN users u ON u.id = b.user_id WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL FOR SHARE OF u, b;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM identities i WHERE i.user_id = p_user AND i.surface = 'slack' AND i.workspace_id = p_team;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF seen IS NULL THEN
    INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version)
      VALUES (p_bot, p_user, p_app_id, p_team, p_bot_user_id, p_name, p_gen) ON CONFLICT (bot_id) DO NOTHING;
  ELSE
    SELECT 'slack/' || a.user_id || '/' || a.bot_id || '/' || a.app_id || '/' || a.version INTO old_ref FROM bot_slack_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user AND a.version = seen;
    UPDATE bot_slack_apps SET app_id = p_app_id, team_id = p_team, bot_user_id = p_bot_user_id, app_name = p_name, status = 'ok', version = p_gen, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND version = seen AND p_gen > seen;
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN
    UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user;
    UPDATE discord_secrets SET state = 'retired' WHERE ref = old_ref AND user_id = p_user AND ref <> new_ref;
  END IF;
  RETURN n;
END
$f$;


DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.bot_own_app_hold(uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_own_app_hold(uuid, uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_own_app_hold(uuid, uuid, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.bot_tools(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_tools(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_tools(uuid, uuid) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.bot_tools_set(uuid, uuid, boolean, jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_tools_set(uuid, uuid, boolean, jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_tools_set(uuid, uuid, boolean, jsonb) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.slack_app_attach(uuid, uuid, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.slack_app_attach(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.slack_app_attach(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_web');
END
$grants$;
