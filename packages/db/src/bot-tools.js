// The form with a bot's tools in Slack and Discord (apps/gateway/src/forms/tools.js). The gateway takes requests from outside, so it can't read the tables of
// tools: it has this one routine, for one person's own bot, which never gives an address or where a key is kept. What the form changes, the worker does.
// Migration 0052 is built from this text, and a test keeps them equal.
export const BOT_TOOLS_ROUTINES = Object.freeze(['bot_tools(uuid, uuid, text[])']);

export const botToolsSql = () => `-- The tools somebody has connected, and whether this bot of theirs has each one on. p_ready: addresses everyone knows, of tools that need no key; ready says which of
-- those it is. extra: is there a ? in the address. approved: turned on while every call goes through the relay (0048). Null for a bot that is not theirs.
CREATE FUNCTION bot_tools(p_user uuid, p_bot uuid, p_ready text[]) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'host', c.host, 'ready', CASE WHEN c.url = ANY (p_ready) THEN c.url END,
      'extra', strpos(c.url, '?') > 0, 'auth', c.auth, 'status', c.status, 'on', bc.connection_id IS NOT NULL, 'approved', coalesce(bc.with_approval, false)) ORDER BY c.name, c.id)
    FROM connections c LEFT JOIN bot_connections bc ON bc.connection_id = c.id AND bc.bot_id = b.id
    WHERE c.user_id = b.user_id AND c.provider LIKE 'mcp:%'), '[]')
  FROM bots b JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL
  WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL;
$f$;
`;
