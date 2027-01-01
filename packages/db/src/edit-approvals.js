// The owner's own words in a tool call, before they allow it (packages/connectors/src/relay/edit.js). A stored request never changes, not even here: an edit ends
// it and puts another one in its place, which gets its own card and needs its own Allow. Migration 0062 is built from this text, and a test keeps them equal.
export const EDIT_APPROVALS_ROUTINES = Object.freeze(['tool_approval_open(uuid, uuid, text, text, text, text, text)', 'tool_approval_change(uuid, uuid, text, text, text, text, jsonb)']);

/**
 * What of a call its owner can change: by the tool's whole address, the exact name of the call, and the fields at its top that hold words somebody wrote. Only what the
 * tool's own docs or code show to be that, never what says who or what a call is about: a name alone can't tell ("text" may be how something is found). So no Edit
 * for any other tool or call, and none for a call that is renamed. The form (packages/connectors/src/relay/edit.js) and the database both go by this.
 */
export const EDITABLE = Object.freeze({
  // Linear publishes no list: these are in two public listings of this server, with their fields. Others name create_issue, update_issue and create_comment, but not their fields: no Edit for those.
  'https://mcp.linear.app/mcp': { save_issue: ['title', 'description'], save_comment: ['body'], save_status_update: ['body'] },
  // https://github.com/mondaycom/mcp, packages/agent-toolkit/src/core/tools/platform-api-tools
  'https://mcp.monday.com/mcp': { create_update: ['body'], create_item: ['name'], create_doc: ['doc_name', 'markdown'], add_content_to_doc: ['markdown'], create_notification: ['text'] },
  // https://developers.intercom.com/docs/guides/mcp
  'https://mcp.intercom.com/mcp': { create_article: ['title', 'description', 'body'], update_article: ['title', 'description', 'body'], add_internal_note: ['body'] },
  // https://github.com/getsentry/sentry-mcp, packages/mcp-core/src/tools/catalog (reason: posted as a comment)
  'https://mcp.sentry.dev/mcp': { add_issue_note: ['text'], update_issue: ['reason'] },
  // https://docs.mem.ai/mcp/supported-tools
  'https://mcp.mem.ai/mcp': { create_note: ['content'], update_note: ['content'] },
});
/** The fields of this call that can be changed. @param {string} url   @param {string} tool   @returns {readonly string[]} */
export const editableFields = (url, tool) => (Object.hasOwn(EDITABLE, url) && Object.hasOwn(EDITABLE[url], tool) ? EDITABLE[url][tool] : []);
const quoted = (names) => names.map((n) => `'${n}'`).join(', ');
const MAY_CHANGE = Object.entries(EDITABLE).flatMap(([url, calls]) => Object.entries(calls).map(([tool, fields]) => `(v_url = '${url}' AND old.tool = '${tool}' AND v_path[1] IN (${quoted(fields)}))`)).join('\n      OR ');

/** The same person, service and direct message as tool_approval_press asks for, and still in time. */
export const THEIRS = `a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)`;

/** The same on one of the other cards for that request (tool-cards.js). */
export const THEIRS_TOO = `a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM tool_cards c JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace_id
          AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
        WHERE c.approval_id = a.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor
          AND ((p_channel IS NULL AND p_message IS NULL) OR (c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message)))`;

export const editApprovalsSql = () => `-- The request that came in the place of this one, when its owner changed the text of it.
ALTER TABLE tool_approvals ADD COLUMN changed_to uuid;

${editRoutinesSql()}`;
/** THEIRS, or on another card too. p_channel and p_message null: which card was pressed isn't known by now. */
export const THEIRS_ANY = `(${THEIRS}
      OR ${THEIRS_TOO.replace(/\n\s+AND \(\(p_channel IS NULL[^]*$/, ')')})`;
/** Its two routines. copies: as since 0085. replace: routineGrantsSql has to follow. */
export const editRoutinesSql = ({ copies = false, replace = false } = {}) => `-- What a request that still waits would send, for the one person who can answer it, where they were asked. p_channel and p_message: the card that was pressed;
-- both null when the form that press opened is sent.
${replace ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION tool_approval_open(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (tool text, args_json text, shown jsonb, guest boolean, left_ms double precision) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT a.tool, a.args_json, a.shown, a.guest_id IS NOT NULL, (EXTRACT(EPOCH FROM a.expires_at - now()) * 1000)::float8 FROM tool_approvals a
    WHERE ${THEIRS}
      AND ((p_channel IS NULL AND p_message IS NULL) OR (a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message))${copies ? `
    OR ${THEIRS_TOO}` : ''};
$f$;

-- Ends that request and puts one in its place that differs only in the texts of p_changes: [{ path, value }], where a text stands now that can be
-- changed (EDITABLE in packages/db/src/edit-approvals.js). p_args is the whole new
-- request as it will be sent. The tool, where it goes, whose question it is and until when it can be answered stay as they were. True: done. False: it doesn't
-- wait any more, or p_args is not the old request with only those texts changed, and then nothing is.
${replace ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION tool_approval_change(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_args text, p_changes jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old tool_approvals; v_args jsonb; c jsonb; v_path text[]; v_url text; v_new uuid := gen_random_uuid();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval
  SELECT a.* INTO old FROM tool_approvals a
    WHERE ${copies ? THEIRS_ANY : THEIRS}
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_args := old.args_json::jsonb;
  SELECT c2.url INTO v_url FROM connections c2 WHERE c2.id = old.connection_id AND c2.user_id = old.user_id;
  FOR c IN SELECT * FROM jsonb_array_elements(p_changes) LOOP
    v_path := ARRAY(SELECT p.name FROM jsonb_array_elements_text(c->'path') WITH ORDINALITY p (name, nr) ORDER BY p.nr);
    IF cardinality(v_path) <> 1 OR (${MAY_CHANGE}) IS NOT TRUE THEN RETURN false; END IF; -- also when there is no address to go by
    IF jsonb_typeof(v_args #> v_path) IS DISTINCT FROM 'string' OR jsonb_typeof(c->'value') IS DISTINCT FROM 'string' THEN RETURN false; END IF;
    v_args := jsonb_set(v_args, v_path, c->'value', false);
  END LOOP;
  IF v_args IS DISTINCT FROM p_args::jsonb OR v_args = old.args_json::jsonb THEN RETURN false; END IF;
  IF old.expires_at <= clock_timestamp() THEN RETURN false; END IF; -- now() is when this began, before it waited for the lock
  UPDATE tool_approvals SET status = 'cancelled', decided_at = now(), changed_to = v_new, args_json = '' WHERE id = old.id;
  INSERT INTO tool_approvals (id, user_id, bot_id, run_id, guest_id, connection_id, grant_id, tool, args_json, digest, expires_at, shown)
    VALUES (v_new, old.user_id, old.bot_id, old.run_id, old.guest_id, old.connection_id, old.grant_id, old.tool, p_args,
      encode(sha256(convert_to(old.tool || E'\\n' || p_args, 'UTF8')), 'hex'), old.expires_at, old.shown);
  RETURN true;
END
$f$;
`;
