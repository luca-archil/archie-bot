DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE bots, tool_approvals IN SHARE ROW EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;

-- The bots that work on their own. Written only by bot_alone_set.
CREATE TABLE bot_alone (
  bot_id     uuid PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now()
);
DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT ON %I.bot_alone TO archie_web', current_schema());
END
$rights$;

-- alone_id: the row of bot_alone a call goes under. It may be gone since. unasked: nobody pressed anything for it: it had no card, or the time on its card was up.
ALTER TABLE tool_approvals ADD COLUMN alone_id uuid, ADD COLUMN unasked boolean NOT NULL DEFAULT false;
ALTER TABLE tool_approvals ADD CONSTRAINT tool_approvals_unasked_check CHECK (NOT unasked OR alone_id IS NOT NULL);

-- Its owner's word, from the page or a command of theirs: never a bot's. p_on null only asks. Turning it off also ends what waits or was let through and isn't on its way yet.
-- Null: no such bot of theirs. The requests come before the row, as in the last look before a call goes (alone_goes).
CREATE FUNCTION bot_alone_set(p_user uuid, p_bot uuid, p_on boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval
  PERFORM 1 FROM bots b JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL FOR SHARE OF b;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_on THEN
    INSERT INTO bot_alone (bot_id) VALUES (p_bot) ON CONFLICT DO NOTHING;
  ELSIF NOT p_on THEN
    UPDATE tool_approvals SET status = 'cancelled' WHERE bot_id = p_bot AND alone_id IS NOT NULL AND status IN ('pending', 'approved');
    DELETE FROM bot_alone WHERE bot_id = p_bot;
  END IF;
  RETURN EXISTS (SELECT 1 FROM bot_alone WHERE bot_id = p_bot);
END
$f$;

-- A call of such a bot, put down as allowed without a card, or (p_counts) as one whose card says that it goes by itself. Null: its owner is asked, as for any other bot.
CREATE FUNCTION use_alone(p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_grant uuid, p_tool text, p_args text, p_digest text, p_shown text, p_counts boolean, p_wait_ms integer, p_max_user integer, p_max_bot integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE v_alone uuid; v_made uuid; v_at timestamptz;
BEGIN
  IF p_counts IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval
  SELECT s.id INTO v_alone FROM bot_alone s
    JOIN bots b ON b.id = s.bot_id AND b.user_id = p_user AND b.deleted_at IS NULL
    JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL AND u.paused_at IS NULL
    JOIN relay_grants g ON g.id = p_grant AND g.user_id = p_user AND g.bot_id = b.id AND g.run_id = p_run AND g.connection_id = p_conn AND g.guest_id IS NULL AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
    JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
      AND c.host NOT IN ('gmailmcp.googleapis.com', 'pages.archie-look-up')
    JOIN runs r ON r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > clock_timestamp() AND r.stop_asked_at IS NULL
      AND r.trigger_kind IN ('message', 'schedule') AND r.handed_from IS NULL
    WHERE s.bot_id = p_bot
      AND (p_tool <> 'act_for_good' OR (p_counts AND c.host IN ('discord.archie-look-up', 'slack.archie-look-up') AND coalesce(p_args::jsonb->>'action' IN ('crosspost_message', 'chat.postEphemeral'), false)))
      -- Where others read what comes back: only a change in its own app, or with the countdown what a connected tool adds. Never a look.
      AND ((p_counts AND (p_tool = 'act_for_good' OR c.host NOT IN ('discord.archie-look-up', 'slack.archie-look-up'))) OR (p_tool = 'act' AND c.host IN ('discord.archie-look-up', 'slack.archie-look-up')) OR r.reply_to->'private' = 'true'::jsonb OR (coalesce(r.reply_to->>'externalUserId', '') <> '' AND coalesce(r.reply_to->>'channelId', '') = ''))
    FOR SHARE OF s;
  IF v_alone IS NULL OR (SELECT ((WITH RECURSIVE line AS (
          SELECT id, bot_id, had_mail, handed_from FROM runs WHERE id = a.run_id AND user_id = a.user_id
          UNION SELECT r.id, r.bot_id, r.had_mail, r.handed_from FROM runs r JOIN line l ON r.id = l.handed_from WHERE r.user_id = a.user_id),
        part AS (SELECT a.bot_id AS bot_id UNION SELECT bot_id FROM line),
        near AS (SELECT bot_id FROM part UNION SELECT other.bot_id FROM part JOIN shared_folder_bots mine ON mine.bot_id = part.bot_id
          JOIN shared_folders f ON f.id = mine.folder_id AND f.deleted_at IS NULL JOIN shared_folder_bots other ON other.folder_id = f.id)
        SELECT EXISTS (SELECT 1 FROM line WHERE had_mail)
          OR EXISTS (SELECT 1 FROM near JOIN bot_connections bc ON bc.bot_id = near.bot_id AND bc.user_id = a.user_id JOIN connections c ON c.id = bc.connection_id AND c.host = 'gmailmcp.googleapis.com')) OR (WITH RECURSIVE kin AS (
          SELECT a.bot_id AS bot_id
          UNION SELECT n.bot_id FROM kin CROSS JOIN LATERAL (
            SELECT f.bot_id FROM runs r JOIN runs f ON f.id = r.handed_from AND f.user_id = r.user_id WHERE r.bot_id = kin.bot_id AND r.user_id = a.user_id
            UNION ALL SELECT other.bot_id FROM folder_bots_ever mine JOIN folder_bots_ever other ON other.folder_id = mine.folder_id WHERE mine.bot_id = kin.bot_id) n)
        SELECT EXISTS (SELECT 1 FROM kin JOIN runs r ON r.bot_id = kin.bot_id AND r.user_id = a.user_id AND r.had_mail)
          OR EXISTS (SELECT 1 FROM kin JOIN bots b ON b.id = kin.bot_id AND b.mail_unknown)
          OR EXISTS (SELECT 1 FROM kin JOIN bot_connections bc ON bc.bot_id = kin.bot_id AND bc.user_id = a.user_id JOIN connections c ON c.id = bc.connection_id AND c.host = 'gmailmcp.googleapis.com'))) FROM (SELECT p_run AS run_id, p_user AS user_id, p_bot AS bot_id) a) THEN RETURN NULL; END IF;
  v_at := clock_timestamp();
  IF (SELECT count(*) FROM tool_approvals a WHERE a.bot_id = p_bot AND a.alone_id IS NOT NULL AND (a.created_at AT TIME ZONE 'UTC')::date = (v_at AT TIME ZONE 'UTC')::date) >= 50 THEN RETURN NULL; END IF;
  IF p_counts THEN
    v_made := ask_tool_approval(p_user, p_bot, p_run, p_conn, p_grant, p_tool, p_args, p_digest, p_wait_ms, p_shown, p_max_user, p_max_bot);
    UPDATE tool_approvals SET alone_id = v_alone, shown = shown || '{"sends": 60000}' WHERE id = v_made;
  ELSE
    INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, grant_id, tool, args_json, digest, created_at, expires_at, shown, status, decided_at, alone_id, unasked)
      VALUES (p_user, p_bot, p_run, p_conn, p_grant, p_tool, p_args, p_digest, v_at, v_at + interval '2 minutes', p_shown::jsonb, 'approved', v_at, v_alone, true)
      RETURNING id INTO v_made;
  END IF;
  RETURN v_made;
EXCEPTION WHEN data_exception THEN RETURN NULL; -- a text the database can't read: its owner is asked
END
$f$;

-- The end of the last look before a call goes that nobody pressed anything for, as standing_goes is for a rule. It holds the row until the call is marked as going out: turned off first, and it
-- isn't found here; being turned off now, and that comes after this call.
CREATE FUNCTION alone_goes(p_alone uuid, p_grant uuid, p_run uuid, p_user uuid, p_bot uuid, p_conn uuid, p_until timestamptz)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER AS $f$
BEGIN
  PERFORM 1 FROM bot_alone s WHERE s.id = p_alone AND s.bot_id = p_bot FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM bot_alone s
    JOIN bots b ON b.id = s.bot_id AND b.user_id = p_user AND b.deleted_at IS NULL
    JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL AND u.paused_at IS NULL
    JOIN relay_grants g ON g.id = p_grant AND g.user_id = p_user AND g.bot_id = b.id AND g.run_id = p_run AND g.connection_id = p_conn AND g.guest_id IS NULL AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
    JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
      AND c.host NOT IN ('gmailmcp.googleapis.com', 'pages.archie-look-up')
    JOIN runs r ON r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > clock_timestamp() AND r.stop_asked_at IS NULL
      AND r.trigger_kind IN ('message', 'schedule') AND r.handed_from IS NULL
    WHERE s.id = p_alone AND s.bot_id = p_bot;
  RETURN FOUND AND NOT (SELECT ((WITH RECURSIVE line AS (
          SELECT id, bot_id, had_mail, handed_from FROM runs WHERE id = a.run_id AND user_id = a.user_id
          UNION SELECT r.id, r.bot_id, r.had_mail, r.handed_from FROM runs r JOIN line l ON r.id = l.handed_from WHERE r.user_id = a.user_id),
        part AS (SELECT a.bot_id AS bot_id UNION SELECT bot_id FROM line),
        near AS (SELECT bot_id FROM part UNION SELECT other.bot_id FROM part JOIN shared_folder_bots mine ON mine.bot_id = part.bot_id
          JOIN shared_folders f ON f.id = mine.folder_id AND f.deleted_at IS NULL JOIN shared_folder_bots other ON other.folder_id = f.id)
        SELECT EXISTS (SELECT 1 FROM line WHERE had_mail)
          OR EXISTS (SELECT 1 FROM near JOIN bot_connections bc ON bc.bot_id = near.bot_id AND bc.user_id = a.user_id JOIN connections c ON c.id = bc.connection_id AND c.host = 'gmailmcp.googleapis.com')) OR (WITH RECURSIVE kin AS (
          SELECT a.bot_id AS bot_id
          UNION SELECT n.bot_id FROM kin CROSS JOIN LATERAL (
            SELECT f.bot_id FROM runs r JOIN runs f ON f.id = r.handed_from AND f.user_id = r.user_id WHERE r.bot_id = kin.bot_id AND r.user_id = a.user_id
            UNION ALL SELECT other.bot_id FROM folder_bots_ever mine JOIN folder_bots_ever other ON other.folder_id = mine.folder_id WHERE mine.bot_id = kin.bot_id) n)
        SELECT EXISTS (SELECT 1 FROM kin JOIN runs r ON r.bot_id = kin.bot_id AND r.user_id = a.user_id AND r.had_mail)
          OR EXISTS (SELECT 1 FROM kin JOIN bots b ON b.id = kin.bot_id AND b.mail_unknown)
          OR EXISTS (SELECT 1 FROM kin JOIN bot_connections bc ON bc.bot_id = kin.bot_id AND bc.user_id = a.user_id JOIN connections c ON c.id = bc.connection_id AND c.host = 'gmailmcp.googleapis.com'))) FROM (SELECT p_run AS run_id, p_user AS user_id, p_bot AS bot_id) a) AND p_until > clock_timestamp();
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.bot_alone_set(uuid, uuid, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_alone_set(uuid, uuid, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_alone_set(uuid, uuid, boolean) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_alone_set(uuid, uuid, boolean) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.use_alone(uuid, uuid, uuid, uuid, uuid, text, text, text, text, boolean, integer, integer, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.use_alone(uuid, uuid, uuid, uuid, uuid, text, text, text, text, boolean, integer, integer, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.use_alone(uuid, uuid, uuid, uuid, uuid, text, text, text, text, boolean, integer, integer, integer) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.alone_goes(uuid, uuid, uuid, uuid, uuid, uuid, timestamp with time zone) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.alone_goes(uuid, uuid, uuid, uuid, uuid, uuid, timestamp with time zone) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.alone_goes(uuid, uuid, uuid, uuid, uuid, uuid, timestamp with time zone) TO %I', s, 'archie_web');
END
$grants$;
