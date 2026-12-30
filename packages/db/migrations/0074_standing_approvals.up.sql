-- What a bot may do without asking: one call, on one tool, for a while. Made only by tool_approval_always.
CREATE TABLE standing_approvals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id        uuid NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
  access_gen    bigint NOT NULL, -- the bot's access and the sign-in it was made under: with any other it never counts again
  conn_gen      bigint NOT NULL,
  url           text NOT NULL,
  tool          text NOT NULL,
  covers        text NOT NULL CHECK (covers IN ('reading', 'words', 'same')),
  args          jsonb, -- what every call must say, with nothing where the text is free; null when it only reads
  free          text[] NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  used_on       date, -- the day used_today is of, UTC
  used_today    integer NOT NULL DEFAULT 0,
  used_total    integer NOT NULL DEFAULT 0,
  last_used_at  timestamptz,
  CONSTRAINT standing_approvals_args_check CHECK ((covers = 'reading') = (args IS NULL))
);
CREATE INDEX standing_approvals_bot_idx ON standing_approvals (bot_id, connection_id);
CREATE INDEX standing_approvals_user_idx ON standing_approvals (user_id);

-- The rule a call went by, without a card. The rule may be gone since: this only says that there was one.
ALTER TABLE tool_approvals ADD COLUMN rule_id uuid;

-- The rights runtime.js gives: the web server lists and stops them. Nobody writes one but the routines below.
DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, DELETE ON %I.standing_approvals TO archie_web', current_schema());
END
$rights$;

-- What a call says, with nothing in place of the text in the free fields. A free field that holds anything but text never looks like one that does.
CREATE FUNCTION standing_shape(p_args jsonb, p_free text[]) RETURNS jsonb LANGUAGE sql IMMUTABLE SECURITY DEFINER AS $f$
  SELECT coalesce(jsonb_object_agg(e.key, CASE WHEN e.key <> ALL (p_free) THEN e.value WHEN jsonb_typeof(e.value) = 'string' THEN 'null'::jsonb ELSE jsonb_build_array(e.value) END), '{}'::jsonb)
  FROM jsonb_each(p_args) e
$f$;

-- Its owner's "don't ask again", on the card that waits: allows that request and makes the rule, both or neither. What it covers is worked out here, from the stored
-- request and the tool's own address. p_covers is what its owner was told: with anything else nothing happens. 'made'; 'many': this bot has too many already;
-- null: it doesn't wait any more, its run or its access is over, or no rule may stand for it.
CREATE FUNCTION tool_approval_always(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_covers text, p_days integer)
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
      AND NOT EXISTS (SELECT 1 FROM connections e WHERE e.id = a.connection_id AND e.host IN ('gmailmcp.googleapis.com', 'pages.archie-look-up'))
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
CREATE FUNCTION use_standing_approval(p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_grant uuid, p_tool text, p_args text, p_digest text, p_shown text)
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
      AND NOT EXISTS (SELECT 1 FROM connections e WHERE e.id = g.connection_id AND e.host IN ('gmailmcp.googleapis.com', 'pages.archie-look-up'))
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

-- The end of the last look before such a call is sent, after everything else that look had to wait for. It reads the rule as it is now and holds it until the call is
-- marked as going out: a rule that was stopped first is not found here, and one that is being stopped goes after this call. That may take a while too, so then everything
-- the call needs is read once more, as it is now and by the clock: the account, the bot, its access to the tool, the sign-in, the grant, and the run with its claim.
CREATE FUNCTION standing_goes(p_rule uuid, p_grant uuid, p_run uuid, p_user uuid, p_bot uuid, p_conn uuid, p_tool text, p_counted timestamptz, p_until timestamptz)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER AS $f$
DECLARE v_rule standing_approvals%ROWTYPE;
BEGIN
  SELECT s.* INTO v_rule FROM standing_approvals s WHERE s.id = p_rule AND s.user_id = p_user AND s.bot_id = p_bot AND s.connection_id = p_conn AND s.tool = p_tool FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM relay_grants g
    JOIN users u ON u.id = g.user_id AND u.deleting_at IS NULL
    JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
    JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
    WHERE g.id = p_grant AND g.run_id = p_run AND g.user_id = p_user AND g.bot_id = p_bot AND g.connection_id = p_conn
      AND g.access_gen = v_rule.access_gen AND g.conn_gen = v_rule.conn_gen AND g.url = v_rule.url
      AND g.guest_id IS NULL AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > clock_timestamp());
  RETURN FOUND AND v_rule.expires_at > clock_timestamp() AND p_until > clock_timestamp()
    AND (p_counted AT TIME ZONE 'UTC')::date = (clock_timestamp() AT TIME ZONE 'UTC')::date;
END
$f$;

-- Rules whose days are over go, with what they say. For the worker, which can't read them.
CREATE FUNCTION sweep_standing_approvals() RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  DELETE FROM standing_approvals WHERE expires_at <= now();
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.standing_shape(jsonb, text[]) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.standing_shape(jsonb, text[]) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.standing_goes(uuid, uuid, uuid, uuid, uuid, uuid, text, timestamp with time zone, timestamp with time zone) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.standing_goes(uuid, uuid, uuid, uuid, uuid, uuid, text, timestamp with time zone, timestamp with time zone) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.standing_goes(uuid, uuid, uuid, uuid, uuid, uuid, text, timestamp with time zone, timestamp with time zone) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.sweep_standing_approvals() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.sweep_standing_approvals() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.sweep_standing_approvals() TO %I', s, 'archie_worker');
END
$grants$;
