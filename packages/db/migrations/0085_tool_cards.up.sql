-- The other cards for a request that waits for its owner (tool_approvals), one for each direct message of theirs. ref: null until it is out.
CREATE TABLE tool_cards (
  approval_id  uuid NOT NULL, -- no reference: a request goes with its tool, its bot or the message it is for, and the card can still be there then
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  surface      text NOT NULL,
  workspace_id text NOT NULL,
  actor        text NOT NULL,
  dm           uuid NOT NULL, -- the exact DM verification it goes through (owner_dms)
  ref          jsonb,
  tries        integer NOT NULL DEFAULT 1,
  after        timestamptz NOT NULL,
  closed_at    timestamptz,
  -- Where what was asked may still show: each try to send a card with the place it went to (try, surface, workspaceId, actor, channelId, and messageId once that is known).
  -- One goes only when it is sure that nothing shows there. The card that counts can change places with another (tool_card_here): these keep their own place.
  showing      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(showing) = 'array'),
  PRIMARY KEY (approval_id, surface, workspace_id)
);
CREATE INDEX tool_cards_user_idx ON tool_cards (user_id);
CREATE INDEX tool_cards_open_idx ON tool_cards (approval_id) WHERE ref IS NOT NULL AND closed_at IS NULL;

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT ON %I.tool_cards TO archie_web', current_schema());
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.tool_cards TO archie_worker', current_schema());
END
$rights$;

-- Every bot that ever had a folder: what was in there can be in its conversations and notes long after it was taken out, or the folder deleted. So what may have
-- words of its owner's mail (knowsMailSql in packages/connectors/src/relay/grants.js) is asked here, not in shared_folder_bots, where the row goes.
CREATE TABLE folder_bots_ever (
  folder_id uuid NOT NULL, -- or, for before this was kept, the person's id: see below
  bot_id    uuid NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  PRIMARY KEY (bot_id, folder_id)
);
CREATE INDEX folder_bots_ever_folder_idx ON folder_bots_ever (folder_id);
CREATE FUNCTION folder_bots_keep() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO folder_bots_ever (folder_id, bot_id) VALUES (NEW.folder_id, NEW.bot_id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$f$;
CREATE TRIGGER shared_folder_bots_keep AFTER INSERT ON shared_folder_bots FOR EACH ROW EXECUTE FUNCTION folder_bots_keep();
-- Who was taken out of a folder before now isn't known. So each bot somebody has now counts as having had all their folders, also those that are gone.
INSERT INTO folder_bots_ever (folder_id, bot_id) SELECT b.user_id, b.id FROM bots b JOIN users u ON u.id = b.user_id WHERE u.shared_disk_id IS NOT NULL
  OR EXISTS (SELECT 1 FROM shared_folders f WHERE f.user_id = b.user_id);
INSERT INTO folder_bots_ever (folder_id, bot_id) SELECT f.id, b.id FROM shared_folders f JOIN bots b ON b.user_id = f.user_id;
-- And what a run read of somebody's mail is known since 0076 (had_mail); no version that could read Gmail was older than 0071. Where one start set up both, the version
-- before it had no Gmail and the one after it keeps the mark, so all is known: one try at a start has a minute at most for all its steps (deploy/migrate-on-start.js), and another
-- release can't come in between, as it first waits for that start and then takes a backup. Anywhere else a version without the mark may have served, and nothing
-- says until when. So there each run since 0071 counts as one that read mail, up to now. One that was over before 0071 can't have.
UPDATE runs SET had_mail = true FROM schema_migrations gmail, schema_migrations mark
  WHERE gmail.version = '0071' AND mark.version = '0076' AND mark.applied_at - gmail.applied_at > interval '1 minute'
    AND (runs.finished_at IS NULL OR runs.finished_at >= gmail.applied_at) AND NOT runs.had_mail;

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT ON %I.folder_bots_ever TO archie_web', current_schema());
  EXECUTE format('GRANT SELECT ON %I.folder_bots_ever TO archie_worker', current_schema());
END
$rights$;

-- Makes the card somebody answers on the one that counts, while the request waits and that card is in a direct message that is still its owner's. The two change
-- places, so none is lost. Nothing for any other card. The request stays locked until whoever called this is done: of two answers at once the second finds it decided.
CREATE FUNCTION tool_card_here(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE was tool_approvals; here tool_cards;
BEGIN
  SELECT a.* INTO was FROM tool_approvals a WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.card_ref IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT c.* INTO here FROM tool_cards c
    JOIN owner_dms d ON d.user_id = p_user AND d.surface = c.surface AND d.workspace_id = c.workspace_id AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
    WHERE c.approval_id = p_approval AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor
      AND ((p_channel IS NULL AND p_message IS NULL) OR (c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message))
    FOR UPDATE OF c;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE tool_cards c SET surface = was.card_surface, workspace_id = was.card_workspace, actor = was.card_actor, dm = was.card_dm, ref = was.card_ref,
      showing = (SELECT coalesce(jsonb_agg(s), '[]') FROM jsonb_array_elements(c.showing) s
          WHERE NOT (s @> jsonb_build_object('surface', here.surface, 'workspaceId', here.workspace_id, 'messageId', here.ref->>'messageId')))
        || jsonb_build_object('surface', was.card_surface, 'workspaceId', was.card_workspace, 'actor', was.card_actor, 'channelId', was.card_ref->>'channelId', 'messageId', was.card_ref->>'messageId')
    WHERE c.approval_id = here.approval_id AND c.surface = here.surface AND c.workspace_id = here.workspace_id;
  UPDATE tool_approvals a SET card_surface = here.surface, card_workspace = here.workspace_id, card_actor = here.actor, card_dm = here.dm, card_ref = here.ref WHERE a.id = was.id;
END
$f$;

-- A press on a tool card, in one call. It counts only from the owner, on the message, service, workspace and person the card was sent
-- to, while that is still their recorded direct message, and while the approval is pending and in time. made: this press decided. Otherwise
-- what the approval came to, for the same person on the same card; no row for anybody else. Never the call, its text or its grant.
CREATE OR REPLACE FUNCTION tool_approval_press(p_user uuid, p_approval uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, outcome text, made boolean) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM tool_card_here(p_user, p_approval, p_surface, p_workspace, p_actor, p_channel, p_message);
  RETURN QUERY UPDATE tool_approvals a SET status = CASE WHEN p_yes THEN 'approved' ELSE 'declined' END, decided_at = now()
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
    RETURNING a.status, NULL::text, true;
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT CASE WHEN a.status = 'approved' AND a.expires_at < now() THEN 'expired' ELSE a.status END, a.outcome, false FROM tool_approvals a
    WHERE a.id = p_approval AND a.user_id = p_user AND (a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message
      OR EXISTS (SELECT 1 FROM tool_cards c WHERE c.approval_id = a.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor
        AND c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message));
END
$f$;

-- What a request that still waits would send, for the one person who can answer it, where they were asked. p_channel and p_message: the card that was pressed;
-- both null when the form that press opened is sent.
CREATE OR REPLACE FUNCTION tool_approval_open(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (tool text, args_json text, shown jsonb, guest boolean, left_ms double precision) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT a.tool, a.args_json, a.shown, a.guest_id IS NOT NULL, (EXTRACT(EPOCH FROM a.expires_at - now()) * 1000)::float8 FROM tool_approvals a
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
      AND ((p_channel IS NULL AND p_message IS NULL) OR (a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message))
    OR a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM tool_cards c JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace_id
          AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
        WHERE c.approval_id = a.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor
          AND ((p_channel IS NULL AND p_message IS NULL) OR (c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message)));
$f$;

-- Ends that request and puts one in its place that differs only in the texts of p_changes: [{ path, value }], where a text stands now that can be
-- changed (EDITABLE in packages/db/src/edit-approvals.js). p_args is the whole new
-- request as it will be sent. The tool, where it goes, whose question it is and until when it can be answered stay as they were. True: done. False: it doesn't
-- wait any more, or p_args is not the old request with only those texts changed, and then nothing is.
CREATE OR REPLACE FUNCTION tool_approval_change(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_args text, p_changes jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old tool_approvals; v_args jsonb; c jsonb; v_path text[]; v_url text; v_new uuid := gen_random_uuid();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval
  SELECT a.* INTO old FROM tool_approvals a
    WHERE (a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
      OR a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM tool_cards c JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace_id
          AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
        WHERE c.approval_id = a.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor))
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_args := old.args_json::jsonb;
  SELECT c2.url INTO v_url FROM connections c2 WHERE c2.id = old.connection_id AND c2.user_id = old.user_id;
  FOR c IN SELECT * FROM jsonb_array_elements(p_changes) LOOP
    v_path := ARRAY(SELECT p.name FROM jsonb_array_elements_text(c->'path') WITH ORDINALITY p (name, nr) ORDER BY p.nr);
    IF cardinality(v_path) <> 1 OR ((v_url = 'https://mcp.linear.app/mcp' AND old.tool = 'save_issue' AND v_path[1] IN ('title', 'description'))
      OR (v_url = 'https://mcp.linear.app/mcp' AND old.tool = 'save_comment' AND v_path[1] IN ('body'))
      OR (v_url = 'https://mcp.linear.app/mcp' AND old.tool = 'save_status_update' AND v_path[1] IN ('body'))
      OR (v_url = 'https://mcp.monday.com/mcp' AND old.tool = 'create_update' AND v_path[1] IN ('body'))
      OR (v_url = 'https://mcp.monday.com/mcp' AND old.tool = 'create_item' AND v_path[1] IN ('name'))
      OR (v_url = 'https://mcp.monday.com/mcp' AND old.tool = 'create_doc' AND v_path[1] IN ('doc_name', 'markdown'))
      OR (v_url = 'https://mcp.monday.com/mcp' AND old.tool = 'add_content_to_doc' AND v_path[1] IN ('markdown'))
      OR (v_url = 'https://mcp.monday.com/mcp' AND old.tool = 'create_notification' AND v_path[1] IN ('text'))
      OR (v_url = 'https://mcp.intercom.com/mcp' AND old.tool = 'create_article' AND v_path[1] IN ('title', 'description', 'body'))
      OR (v_url = 'https://mcp.intercom.com/mcp' AND old.tool = 'update_article' AND v_path[1] IN ('title', 'description', 'body'))
      OR (v_url = 'https://mcp.intercom.com/mcp' AND old.tool = 'add_internal_note' AND v_path[1] IN ('body'))
      OR (v_url = 'https://mcp.sentry.dev/mcp' AND old.tool = 'add_issue_note' AND v_path[1] IN ('text'))
      OR (v_url = 'https://mcp.sentry.dev/mcp' AND old.tool = 'update_issue' AND v_path[1] IN ('reason'))
      OR (v_url = 'https://mcp.mem.ai/mcp' AND old.tool = 'create_note' AND v_path[1] IN ('content'))
      OR (v_url = 'https://mcp.mem.ai/mcp' AND old.tool = 'update_note' AND v_path[1] IN ('content'))) IS NOT TRUE THEN RETURN false; END IF; -- also when there is no address to go by
    IF jsonb_typeof(v_args #> v_path) IS DISTINCT FROM 'string' OR jsonb_typeof(c->'value') IS DISTINCT FROM 'string' THEN RETURN false; END IF;
    v_args := jsonb_set(v_args, v_path, c->'value', false);
  END LOOP;
  IF v_args IS DISTINCT FROM p_args::jsonb OR v_args = old.args_json::jsonb THEN RETURN false; END IF;
  IF old.expires_at <= clock_timestamp() THEN RETURN false; END IF; -- now() is when this began, before it waited for the lock
  UPDATE tool_approvals SET status = 'cancelled', decided_at = now(), changed_to = v_new, args_json = '' WHERE id = old.id;
  INSERT INTO tool_approvals (id, user_id, bot_id, run_id, guest_id, connection_id, grant_id, tool, args_json, digest, expires_at, shown)
    VALUES (v_new, old.user_id, old.bot_id, old.run_id, old.guest_id, old.connection_id, old.grant_id, old.tool, p_args,
      encode(sha256(convert_to(old.tool || E'\n' || p_args, 'UTF8')), 'hex'), old.expires_at, old.shown);
  RETURN true;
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
    WHERE (a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
      OR a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM tool_cards c JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace_id
          AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
        WHERE c.approval_id = a.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor))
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
  -- Only now, with all of it: the card it was said on is the one that counts. If that one is no longer its owner's, the rule goes too (see the end).
  PERFORM tool_card_here(p_user, p_approval, p_surface, p_workspace, p_actor, NULL, NULL);
  UPDATE tool_approvals SET status = 'approved', decided_at = now() WHERE id = old.id AND card_surface = p_surface AND card_workspace = p_workspace AND card_actor = p_actor;
  IF NOT FOUND THEN RAISE data_exception; END IF;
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
  EXECUTE format('ALTER FUNCTION %I.tool_card_here(uuid, uuid, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_card_here(uuid, uuid, text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.tool_approval_press(uuid, uuid, boolean, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_press(uuid, uuid, boolean, text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_press(uuid, uuid, boolean, text, text, text, text, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.tool_approval_open(uuid, uuid, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_open(uuid, uuid, text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_open(uuid, uuid, text, text, text, text, text) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_open(uuid, uuid, text, text, text, text, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.tool_approval_change(uuid, uuid, text, text, text, text, jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_change(uuid, uuid, text, text, text, text, jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_change(uuid, uuid, text, text, text, text, jsonb) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_change(uuid, uuid, text, text, text, text, jsonb) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_always(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text) TO %I', s, 'archie_web');
END
$grants$;
