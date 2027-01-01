-- What the private card says, for the one who asked and nobody else (no row), nor when the bot can have words of their mail by now. Once it is over: only what it came to.
CREATE OR REPLACE FUNCTION tool_note_open(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_via text, p_gen integer)
RETURNS TABLE (status text, outcome text, tool text, args_json text, shown jsonb, bot text, left_ms double precision, key uuid) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  v_now timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  v_now := clock_timestamp();
  RETURN QUERY SELECT CASE WHEN a.status IN ('pending', 'approved') AND a.expires_at <= v_now THEN 'expired' ELSE a.status END, a.outcome,
      CASE WHEN w.waits THEN a.tool END, CASE WHEN w.waits THEN a.args_json END, CASE WHEN w.waits THEN a.shown END,
      CASE WHEN w.waits THEN (SELECT b.name FROM bots b WHERE b.id = a.bot_id) END,
      CASE WHEN w.waits THEN (EXTRACT(EPOCH FROM a.expires_at - v_now) * 1000)::float8 END, CASE WHEN w.waits THEN n.key END
    FROM tool_notes n JOIN tool_approvals a ON a.id = n.approval_id AND a.user_id = n.user_id CROSS JOIN LATERAL (SELECT a.status = 'pending' AND a.expires_at > v_now AS waits) w
    WHERE n.approval_id = p_approval AND n.user_id = p_user AND n.place->>'surface' = p_surface AND coalesce(n.place->>'workspaceId', '') = p_workspace AND n.place->>'externalUserId' = p_actor
      AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL WHERE i.user_id = n.user_id AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor) AND (p_via IS NULL OR n.place->>'gen' = p_gen::text) AND NOT quiet_there(n.place) AND (NOT EXISTS (SELECT 1 FROM people_policy) OR people_may(p_surface || ':' || p_actor, false)) AND (n.place->>'via' IS NULL AND p_via IS NULL OR n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_discord_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id
        AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok')) AND NOT ((WITH RECURSIVE line AS (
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
          OR EXISTS (SELECT 1 FROM kin JOIN bot_connections bc ON bc.bot_id = kin.bot_id AND bc.user_id = a.user_id JOIN connections c ON c.id = bc.connection_id AND c.host = 'gmailmcp.googleapis.com')));
END
$f$;

-- The answer on that private card. p_key: only its own buttons have it. The card in the direct message stays the one that counts, and has to be in a direct message that
-- is still its owner's: everything after this (consume, dispatch) goes by that one. made: this press decided; otherwise what the request came to. No row for anybody else.
CREATE OR REPLACE FUNCTION tool_note_press(p_user uuid, p_approval uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_key text, p_via text, p_gen integer)
RETURNS TABLE (status text, outcome text, made boolean) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  -- In the order a removal from the list and disconnecting take them (people.js): the list, the owner, the account pressed with, the request; the app after its owner. So each of those
  -- comes before this press or after all of it, and what is looked at below is as of then.
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  IF EXISTS (SELECT 1 FROM people_policy) AND people_may(p_surface || ':' || p_actor, false) IS NOT TRUE THEN RETURN; END IF;
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_via LIKE 'slack:%' THEN
    PERFORM 1 FROM bot_slack_apps d WHERE d.user_id = p_user AND p_via = 'slack:' || d.app_id AND d.version = p_gen AND d.status = 'ok' AND d.channels FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
  ELSIF p_via IS NOT NULL THEN
    PERFORM 1 FROM bot_discord_apps d WHERE d.user_id = p_user AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok' FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  PERFORM 1 FROM identities i WHERE i.user_id = p_user AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor FOR KEY SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  -- The bot it was asked through, as the page takes it to make it silent in a channel: that comes before all of this or after it.
  PERFORM 1 FROM bots b WHERE b.user_id = p_user AND b.id = (SELECT (n.place->>'botId')::uuid FROM tool_notes n WHERE n.approval_id = p_approval AND n.user_id = p_user) FOR SHARE;
  PERFORM 1 FROM tool_approvals a WHERE a.id = p_approval AND a.user_id = p_user FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM tool_notes n JOIN tool_approvals a ON a.id = n.approval_id AND a.user_id = n.user_id WHERE n.approval_id = p_approval AND n.user_id = p_user AND n.place->>'surface' = p_surface AND coalesce(n.place->>'workspaceId', '') = p_workspace AND n.place->>'externalUserId' = p_actor
      AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL WHERE i.user_id = n.user_id AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor) AND (p_via IS NULL OR n.place->>'gen' = p_gen::text) AND NOT quiet_there(n.place) AND n.key::text = p_key AND ((n.place->>'via' IS NULL AND p_via IS NULL OR n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_discord_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id
        AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok')) OR (n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_slack_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id AND p_surface = 'slack'
        AND p_via = 'slack:' || d.app_id AND d.team_id = p_workspace AND d.version = p_gen AND d.status = 'ok' AND d.channels))) AND NOT ((WITH RECURSIVE line AS (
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
          OR EXISTS (SELECT 1 FROM kin JOIN bot_connections bc ON bc.bot_id = kin.bot_id AND bc.user_id = a.user_id JOIN connections c ON c.id = bc.connection_id AND c.host = 'gmailmcp.googleapis.com')))) THEN RETURN; END IF;
  -- Its buttons reach us, then: the next cards needn't say what to do when they don't.
  UPDATE bot_slack_apps d SET buttons_app = d.app_id WHERE d.user_id = p_user AND p_via = 'slack:' || d.app_id AND d.buttons_app IS DISTINCT FROM d.app_id;
  RETURN QUERY UPDATE tool_approvals a SET status = CASE WHEN p_yes THEN 'approved' ELSE 'declined' END, decided_at = now()
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
    RETURNING a.status, NULL::text, true;
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT CASE WHEN a.status = 'approved' AND a.expires_at < now() THEN 'expired' ELSE a.status END, a.outcome, false FROM tool_approvals a WHERE a.id = p_approval AND a.user_id = p_user;
END
$f$;

-- What the private card says, for the one who asked and nobody else (no row). key: only while it can still be answered.
CREATE OR REPLACE FUNCTION asked_note_open(p_user uuid, p_id uuid, p_surface text, p_workspace text, p_actor text, p_via text, p_gen integer)
RETURNS TABLE (status text, says text, bot text, places jsonb, key uuid) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  v_now timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  v_now := clock_timestamp();
  RETURN QUERY SELECT CASE WHEN a.status = 'pending' AND a.expires_at <= v_now THEN 'expired' ELSE a.status END, a.says, (SELECT b.name FROM bots b WHERE b.id = a.bot_id),
      jsonb_path_query_array(a.changes, '$.add[*].spec.to') || jsonb_path_query_array(a.changes, '$.cancel[*].spec.to'), CASE WHEN a.status = 'pending' AND a.expires_at > v_now THEN n.key END
    FROM asked_notes n JOIN asked_changes a ON a.id = n.asked_id AND a.user_id = n.user_id WHERE n.asked_id = p_id AND n.user_id = p_user AND n.place->>'surface' = p_surface AND coalesce(n.place->>'workspaceId', '') = p_workspace AND n.place->>'externalUserId' = p_actor
      AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL WHERE i.user_id = n.user_id AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor) AND (p_via IS NULL OR n.place->>'gen' = p_gen::text) AND NOT quiet_there(n.place) AND (NOT EXISTS (SELECT 1 FROM people_policy) OR people_may(p_surface || ':' || p_actor, false)) AND (n.place->>'via' IS NULL AND p_via IS NULL OR n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_discord_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id
        AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok')) AND NOT (jsonb_path_exists(a.changes, '$.add[*].spec ? (@.what == "mail")') OR jsonb_path_exists(a.changes, '$.cancel[*].spec ? (@.what == "mail")'));
END
$f$;
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.tool_note_open(uuid, uuid, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_note_open(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_note_open(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.tool_note_press(uuid, uuid, boolean, text, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_note_press(uuid, uuid, boolean, text, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_note_press(uuid, uuid, boolean, text, text, text, text, text, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.asked_note_open(uuid, uuid, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.asked_note_open(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.asked_note_open(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_gateway');
END
$grants$;
