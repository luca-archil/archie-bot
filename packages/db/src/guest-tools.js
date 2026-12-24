/** What an owner can let others use through a bot, each off until switched on (bots.guest_tools, migrations 0038 and 0039). packages/provision/src/guest.js says what each one is to Claude Code. */
export const GUEST_TOOLS = Object.freeze(['web_search', 'linear']);
/** The tools among them that a person connected, by the address they are at. Each request waits for the owner's Allow, so they need the tool relay: without it they do nothing. */
export const GUEST_TOOL_HOSTS = Object.freeze({ linear: 'mcp.linear.app' });

const own = (table, on) => `EXISTS (SELECT 1 FROM ${table} a WHERE a.bot_id = m.bot_id AND a.user_id = m.user_id AND a.version = m.gen AND a.status = 'ok' AND ${on} AND a.guests_rev = m.guests_rev)`;

/** Migration 0039. */
export function guestLinearSql() {
  return `-- Linear for somebody other than the owner: the grants and approvals of the tool relay can now be for one message of theirs (guest_messages)
-- instead of a run. Always exactly one of the two. guest_tools_rev: as it was when the grant was made, so turning the tool off ends it for good.
ALTER TABLE bots DROP CONSTRAINT bots_guest_tools_check,
  ADD CONSTRAINT bots_guest_tools_check CHECK (guest_tools <@ ARRAY[${GUEST_TOOLS.map((t) => `'${t}'`).join(', ')}] AND array_position(guest_tools, NULL) IS NULL);
ALTER TABLE relay_grants ALTER COLUMN run_id DROP NOT NULL, ADD COLUMN guest_id uuid REFERENCES guest_messages (id) ON DELETE CASCADE, ADD COLUMN guest_tools_rev integer,
  ADD CONSTRAINT relay_grants_for_one CHECK (num_nonnulls(run_id, guest_id) = 1 AND (guest_id IS NULL) = (guest_tools_rev IS NULL));
ALTER TABLE tool_approvals ALTER COLUMN run_id DROP NOT NULL, ADD COLUMN guest_id uuid REFERENCES guest_messages (id) ON DELETE CASCADE,
  ADD CONSTRAINT tool_approvals_for_one CHECK (num_nonnulls(run_id, guest_id) = 1);
CREATE UNIQUE INDEX relay_grants_guest_live_idx ON relay_grants (guest_id, connection_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX tool_approvals_one_pending_guest_idx ON tool_approvals (guest_id) WHERE status = 'pending';

-- As in 0019. Without a run it is for the message the grant was made for.
${askSql(true)}
-- Is the message this grant was made for still being answered under the same claim, and has its owner let others talk to the bot, and use this tool
-- through it, without a break since? The relay runs in the web service, which has no right on guest_messages: it gets yes or no.
CREATE FUNCTION guest_grant_live(p_grant uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM relay_grants g
    JOIN guest_messages m ON m.id = g.guest_id AND m.user_id = g.user_id AND m.bot_id = g.bot_id AND m.status = 'running' AND m.claim_id = g.claim_id AND m.lease_until > now()
    JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL AND b.guest_tools_rev = g.guest_tools_rev
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id
    WHERE g.id = p_grant AND (${Object.entries(GUEST_TOOL_HOSTS).map(([tool, host]) => `(c.host = '${host}' AND '${tool}' = ANY (b.guest_tools))`).join(' OR ')})
      AND CASE WHEN m.reply_to->>'via' LIKE 'slack:%' THEN ${own('bot_slack_apps', 'a.channels AND a.guests')}
        ELSE ${own('bot_discord_apps', 'a.guests')} END);
$f$;
`;
}

/** ask_tool_approval as of 0039, or (guests: false) as 0019 made it, for the way back. */
export function askSql(guests) {
  return `CREATE OR REPLACE FUNCTION ask_tool_approval(p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_grant uuid, p_tool text, p_args text,
                                  p_digest text, p_wait_ms integer, p_shown text, p_max_user integer, p_max_bot integer)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE made uuid;${guests ? ' guest uuid;' : ''}
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0));
${guests ? '  IF p_run IS NULL THEN SELECT guest_id INTO guest FROM relay_grants WHERE id = p_grant AND user_id = p_user AND bot_id = p_bot; END IF;\n' : ''}  IF (SELECT count(*) FROM tool_approvals WHERE user_id = p_user AND status = 'pending') >= p_max_user THEN RETURN NULL; END IF;
  IF (SELECT count(*) FROM tool_approvals WHERE bot_id = p_bot AND status = 'pending') >= p_max_bot THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM tool_approvals WHERE ${guests ? '(run_id = p_run OR guest_id = guest)' : 'run_id = p_run'} AND status = 'pending') THEN RETURN NULL; END IF;
  INSERT INTO tool_approvals (user_id, bot_id, run_id,${guests ? ' guest_id,' : ''} connection_id, grant_id, tool, args_json, digest, expires_at, shown)
    VALUES (p_user, p_bot, p_run,${guests ? ' guest,' : ''} p_conn, p_grant, p_tool, p_args, p_digest, now() + p_wait_ms * interval '1 millisecond', p_shown::jsonb)
    RETURNING id INTO made;
  RETURN made;
END $$;
`;
}
