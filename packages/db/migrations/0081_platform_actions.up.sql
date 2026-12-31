-- Discord and Slack, with the bot's own app, are two more tools that need no key; and what can't be undone there asks each time.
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
DECLARE a jsonb; v_known record; t record; v_id uuid; v_access bigint;
BEGIN
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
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
    ELSE
      SELECT c.id, c.url, c.status, c.conn_gen INTO t FROM connections c WHERE c.id = (a->>'id')::uuid AND c.user_id = p_user AND c.provider LIKE 'mcp:%' FOR UPDATE;
      IF NOT FOUND OR t.status <> 'active' OR t.conn_gen IS DISTINCT FROM (a->>'gen')::bigint THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      v_id := t.id;
      v_access := (SELECT bc.access_gen FROM bot_connections bc WHERE bc.bot_id = p_bot AND bc.connection_id = v_id);
      IF v_access IS DISTINCT FROM (a->>'access')::bigint OR ((a->>'on')::boolean AND p_relay AND strpos(t.url, '?') > 0) THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      IF NOT (a->>'on')::boolean THEN
        DELETE FROM bot_connections bc WHERE bc.user_id = p_user AND bc.bot_id = p_bot AND bc.connection_id = v_id;
        UPDATE connections c SET taken_off_at = clock_timestamp() WHERE c.id = v_id;
        CONTINUE;
      END IF;
    END IF;
    UPDATE bots b SET had_tools = true WHERE b.id = p_bot AND NOT b.had_tools;
    INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES (p_user, p_bot, v_id, p_relay)
      ON CONFLICT (bot_id, connection_id) DO UPDATE SET with_approval = true WHERE EXCLUDED.with_approval AND NOT bot_connections.with_approval;
  END LOOP;
  RETURN 'done';
EXCEPTION WHEN SQLSTATE 'AR409' THEN RETURN SQLERRM;
END
$f$;

-- Its owner's "don't ask again", on the card that waits: allows that request and makes the rule, both or neither. What it covers is worked out here, from the stored
-- request and the tool's own address. p_covers is what its owner was told: with anything else nothing happens. 'made'; 'many': this bot has too many already;
-- null: it doesn't wait any more, its run or its access is over, or no rule may stand for it.
CREATE OR REPLACE FUNCTION tool_approval_always(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_covers text, p_days integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old tool_approvals; v_at record; v_args jsonb; v_free text[]; v_covers text; v_rule uuid;
BEGIN
  IF p_days IS NULL OR p_days NOT IN (30, 7, 1) THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval
  SELECT a.* INTO old FROM tool_approvals a
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
      AND (a.guest_id IS NULL
      AND a.tool <> 'act_for_good'
      AND NOT EXISTS (SELECT 1 FROM connections e WHERE e.id = a.connection_id AND e.host IN ('gmailmcp.googleapis.com', 'pages.archie-look-up', 'discord.archie-look-up', 'slack.archie-look-up'))
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = a.run_id AND r.user_id = a.user_id
      AND r.trigger_kind IN ('message', 'schedule', 'task', 'watch') AND to_jsonb(r)->>'handed_from' IS NULL
      AND (r.reply_to->'private' = 'true'::jsonb OR (coalesce(r.reply_to->>'externalUserId', '') <> '' AND coalesce(r.reply_to->>'channelId', '') = ''))))
    FOR UPDATE;
  IF NOT FOUND OR old.expires_at <= clock_timestamp() THEN RETURN NULL; END IF;
  SELECT c.url, c.host, c.conn_gen, bc.access_gen INTO v_at FROM relay_grants g
    JOIN bots b ON b.id = g.bot_id AND b.deleted_at IS NULL
    JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
    WHERE g.id = old.grant_id AND g.user_id = old.user_id AND g.bot_id = old.bot_id AND g.connection_id = old.connection_id AND g.run_id = old.run_id
      AND g.guest_id IS NULL AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > clock_timestamp());
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_args := old.args_json::jsonb;
  IF jsonb_typeof(v_args) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  v_free := ARRAY(SELECT f.name FROM jsonb_array_elements_text('{"https://mcp.linear.app/mcp":{"save_issue":["title","description"],"save_comment":["body"],"save_status_update":["body"]},"https://mcp.monday.com/mcp":{"create_update":["body"],"create_item":["name"],"create_doc":["doc_name","markdown"],"add_content_to_doc":["markdown"],"create_notification":["text"]},"https://mcp.intercom.com/mcp":{"create_article":["title","description","body"],"update_article":["title","description","body"],"add_internal_note":["body"]},"https://mcp.sentry.dev/mcp":{"add_issue_note":["text"],"update_issue":["reason"]},"https://mcp.mem.ai/mcp":{"create_note":["content"],"update_note":["content"]}}'::jsonb->v_at.url->old.tool) WITH ORDINALITY f (name, nr)
    WHERE jsonb_typeof(v_args->f.name) = 'string' ORDER BY f.nr);
  IF coalesce('{"api.githubcopilot.com":["issue_read","list_issues","search_issues","pull_request_read","list_pull_requests","search_pull_requests"],"mcp.notion.com":["notion-search","notion-fetch"],"calendarmcp.googleapis.com":["list_calendars","list_events","get_event","search_events","suggest_time"]}'::jsonb->v_at.host ? old.tool, false) THEN
    v_covers := 'reading'; v_free := '{}'; v_args := NULL;
  ELSE
    v_covers := CASE WHEN cardinality(v_free) > 0 THEN 'words' ELSE 'same' END;
    v_args := standing_shape(v_args, v_free);
  END IF;
  IF v_covers IS DISTINCT FROM p_covers THEN RETURN NULL; END IF;
  -- The same one again only lasts longer: how often it was used today still counts.
  UPDATE standing_approvals s SET expires_at = now() + make_interval(days => p_days)
    WHERE s.id = (SELECT o.id FROM standing_approvals o WHERE o.user_id = old.user_id AND o.bot_id = old.bot_id AND o.connection_id = old.connection_id AND o.access_gen = v_at.access_gen AND o.conn_gen = v_at.conn_gen
      AND o.url = v_at.url AND o.tool = old.tool AND o.covers = v_covers AND o.free = v_free AND o.args IS NOT DISTINCT FROM v_args LIMIT 1)
    RETURNING s.id INTO v_rule;
  IF v_rule IS NULL THEN
    IF (SELECT count(*) FROM standing_approvals s JOIN bot_connections bc ON bc.bot_id = s.bot_id AND bc.connection_id = s.connection_id AND bc.access_gen = s.access_gen
        JOIN connections c ON c.id = s.connection_id AND c.conn_gen = s.conn_gen WHERE s.bot_id = old.bot_id AND s.expires_at > now()) >= 20 THEN RETURN 'many'; END IF;
    INSERT INTO standing_approvals (user_id, bot_id, connection_id, access_gen, conn_gen, url, tool, covers, args, free, expires_at)
      VALUES (old.user_id, old.bot_id, old.connection_id, v_at.access_gen, v_at.conn_gen, v_at.url, old.tool, v_covers, v_args, v_free, now() + make_interval(days => p_days));
  END IF;
  UPDATE tool_approvals SET status = 'approved', decided_at = now() WHERE id = old.id;
  RETURN 'made';
EXCEPTION WHEN data_exception THEN RETURN NULL; -- a text the database can't hold (a zero byte, half a letter): no rule for that call, its card still works
END
$f$;

-- A call a rule covers, put down as allowed without a card, and counted. Null: no rule covers it, so its owner is asked.
CREATE OR REPLACE FUNCTION use_standing_approval(p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_grant uuid, p_tool text, p_args text, p_digest text, p_shown text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE v_rule uuid; v_made uuid; v_args jsonb; v_at timestamptz; v_day date;
BEGIN
  v_args := p_args::jsonb;
  IF jsonb_typeof(v_args) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval: two calls never take the same last use
  SELECT s.id INTO v_rule FROM standing_approvals s
    JOIN relay_grants g ON g.id = p_grant AND g.user_id = s.user_id AND g.bot_id = s.bot_id AND g.run_id = p_run AND g.connection_id = s.connection_id
      AND g.guest_id IS NULL AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > clock_timestamp())
    JOIN bots b ON b.id = s.bot_id AND b.deleted_at IS NULL
    JOIN bot_connections bc ON bc.bot_id = s.bot_id AND bc.connection_id = s.connection_id AND bc.user_id = s.user_id AND bc.access_gen = s.access_gen AND g.access_gen = s.access_gen
    JOIN connections c ON c.id = s.connection_id AND c.user_id = s.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.conn_gen = s.conn_gen AND c.url = s.url AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND g.conn_gen = s.conn_gen
    WHERE s.user_id = p_user AND s.bot_id = p_bot AND s.connection_id = p_conn AND s.tool = p_tool AND s.expires_at > clock_timestamp()
      AND (s.covers = 'reading' OR standing_shape(v_args, s.free) = s.args)
      AND (g.guest_id IS NULL
      AND p_tool <> 'act_for_good'
      AND NOT EXISTS (SELECT 1 FROM connections e WHERE e.id = g.connection_id AND e.host IN ('gmailmcp.googleapis.com', 'pages.archie-look-up', 'discord.archie-look-up', 'slack.archie-look-up'))
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = g.run_id AND r.user_id = g.user_id
      AND r.trigger_kind IN ('message', 'schedule', 'task', 'watch') AND to_jsonb(r)->>'handed_from' IS NULL
      AND (r.reply_to->'private' = 'true'::jsonb OR (coalesce(r.reply_to->>'externalUserId', '') <> '' AND coalesce(r.reply_to->>'channelId', '') = ''))))
    ORDER BY s.created_at LIMIT 1 FOR UPDATE OF s;
  IF v_rule IS NULL THEN RETURN NULL; END IF;
  -- The time once both locks are held, one for the count and for the row: the row goes out only on the day it was counted on. The count never goes back a day.
  v_at := clock_timestamp(); v_day := (v_at AT TIME ZONE 'UTC')::date;
  UPDATE standing_approvals s SET used_today = CASE WHEN s.used_on = v_day THEN s.used_today + 1 ELSE 1 END, used_on = v_day, used_total = s.used_total + 1, last_used_at = v_at
    WHERE s.id = v_rule AND s.expires_at > v_at AND (s.used_on IS NULL OR s.used_on < v_day OR (s.used_on = v_day AND s.used_today < 20));
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, grant_id, tool, args_json, digest, created_at, expires_at, shown, status, decided_at, rule_id)
    VALUES (p_user, p_bot, p_run, p_conn, p_grant, p_tool, p_args, p_digest, v_at, v_at + interval '2 minutes', p_shown::jsonb, 'approved', v_at, v_rule)
    RETURNING id INTO v_made;
  RETURN v_made;
EXCEPTION WHEN data_exception THEN RETURN NULL;
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.bot_tools(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_tools(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_tools(uuid, uuid) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.bot_tools_set(uuid, uuid, boolean, jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_tools_set(uuid, uuid, boolean, jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_tools_set(uuid, uuid, boolean, jsonb) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) TO %I', s, 'archie_web');
END
$grants$;
