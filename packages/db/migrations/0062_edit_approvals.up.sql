-- The request that came in the place of this one, when its owner changed the text of it.
ALTER TABLE tool_approvals ADD COLUMN changed_to uuid;

-- What a request that still waits would send, for the one person who can answer it, where they were asked. p_channel and p_message: the card that was pressed;
-- both null when the form that press opened is sent.
CREATE FUNCTION tool_approval_open(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (tool text, args_json text, shown jsonb, guest boolean, left_ms double precision) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT a.tool, a.args_json, a.shown, a.guest_id IS NOT NULL, (EXTRACT(EPOCH FROM a.expires_at - now()) * 1000)::float8 FROM tool_approvals a
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
      AND ((p_channel IS NULL AND p_message IS NULL) OR (a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message));
$f$;

-- Ends that request and puts one in its place that differs only in the texts of p_changes: [{ path, value }], where a text stands now that can be
-- changed (EDITABLE in packages/db/src/edit-approvals.js). p_args is the whole new
-- request as it will be sent. The tool, where it goes, whose question it is and until when it can be answered stay as they were. True: done. False: it doesn't
-- wait any more, or p_args is not the old request with only those texts changed, and then nothing is.
CREATE FUNCTION tool_approval_change(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_args text, p_changes jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old tool_approvals; v_args jsonb; c jsonb; v_path text[]; v_host text; v_new uuid := gen_random_uuid();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval
  SELECT a.* INTO old FROM tool_approvals a
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_args := old.args_json::jsonb;
  SELECT c2.host INTO v_host FROM connections c2 WHERE c2.id = old.connection_id AND c2.user_id = old.user_id;
  FOR c IN SELECT * FROM jsonb_array_elements(p_changes) LOOP
    v_path := ARRAY(SELECT p.name FROM jsonb_array_elements_text(c->'path') WITH ORDINALITY p (name, nr) ORDER BY p.nr);
    IF cardinality(v_path) <> 1 OR NOT ((v_host = 'mcp.linear.app' AND old.tool = 'save_issue' AND v_path[1] IN ('title', 'description'))
      OR (v_host = 'mcp.linear.app' AND old.tool = 'create_issue' AND v_path[1] IN ('title', 'description'))
      OR (v_host = 'mcp.linear.app' AND old.tool = 'update_issue' AND v_path[1] IN ('title', 'description'))
      OR (v_host = 'mcp.linear.app' AND old.tool = 'save_comment' AND v_path[1] IN ('body'))
      OR (v_host = 'mcp.linear.app' AND old.tool = 'create_comment' AND v_path[1] IN ('body'))
      OR (v_host = 'mcp.linear.app' AND old.tool = 'save_status_update' AND v_path[1] IN ('body'))
      OR (v_host = 'mcp.monday.com' AND old.tool = 'create_update' AND v_path[1] IN ('body'))
      OR (v_host = 'mcp.monday.com' AND old.tool = 'create_item' AND v_path[1] IN ('name'))
      OR (v_host = 'mcp.monday.com' AND old.tool = 'create_doc' AND v_path[1] IN ('doc_name', 'markdown'))
      OR (v_host = 'mcp.monday.com' AND old.tool = 'add_content_to_doc' AND v_path[1] IN ('markdown'))
      OR (v_host = 'mcp.monday.com' AND old.tool = 'create_notification' AND v_path[1] IN ('text'))
      OR (v_host = 'mcp.intercom.com' AND old.tool = 'create_article' AND v_path[1] IN ('title', 'description', 'body'))
      OR (v_host = 'mcp.intercom.com' AND old.tool = 'update_article' AND v_path[1] IN ('title', 'description', 'body'))
      OR (v_host = 'mcp.intercom.com' AND old.tool = 'add_internal_note' AND v_path[1] IN ('body'))
      OR (v_host = 'mcp.sentry.dev' AND old.tool = 'add_issue_note' AND v_path[1] IN ('text'))
      OR (v_host = 'mcp.sentry.dev' AND old.tool = 'update_issue' AND v_path[1] IN ('reason'))
      OR (v_host = 'mcp.mem.ai' AND old.tool = 'create_note' AND v_path[1] IN ('content'))
      OR (v_host = 'mcp.mem.ai' AND old.tool = 'update_note' AND v_path[1] IN ('content'))) THEN RETURN false; END IF;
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

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.tool_approval_open(uuid, uuid, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_open(uuid, uuid, text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_open(uuid, uuid, text, text, text, text, text) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_open(uuid, uuid, text, text, text, text, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.tool_approval_change(uuid, uuid, text, text, text, text, jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_approval_change(uuid, uuid, text, text, text, text, jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_change(uuid, uuid, text, text, text, text, jsonb) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_approval_change(uuid, uuid, text, text, text, text, jsonb) TO %I', s, 'archie_web');
END
$grants$;
