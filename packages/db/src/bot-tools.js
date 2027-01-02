// The form with a bot's tools in Slack and Discord (apps/gateway/src/forms/tools.js). The gateway takes requests from outside, so it can neither read nor write
// the tables of tools: it has these two routines, for one person's own bot. Neither gives or takes an address, nor says where a key is kept.
// Migrations 0052, 0076, 0081, 0082 and a part of 0101 are built from this text, and a test keeps them equal.
export const BOT_TOOLS_ROUTINES = Object.freeze(['bot_tools(uuid, uuid)', 'bot_tools_set(uuid, uuid, boolean, jsonb)']);

/**
 * The tools that need no key and no sign-in: the only ones that can be connected from a chat, and only at the address that stands here. look_up: archie's own, which
 * don't count towards the most somebody can have. The same as in packages/connectors (everyday.js and presets.js); a test there says when a new one needs a migration.
 */
export const KEYLESS_TOOLS = Object.freeze([
  ...['weather', 'wikipedia', 'books', 'films', 'tv', 'currency', 'pages', 'nearby', 'discord', 'slack'].map((name) => ({ name, url: `https://${name}.archie-look-up/`, lookUp: true })),
  { name: 'kiwi', url: 'https://mcp.kiwi.com/', lookUp: false },
  { name: 'trivago', url: 'https://mcp.trivago.com/mcp', lookUp: false },
]);
export const MOST_TOOLS = 8;
/** Those of 0081 and 0082: what is near its owner came with 0101. */
export const KEYLESS_81 = Object.freeze(KEYLESS_TOOLS.filter((k) => k.name !== 'nearby'));
/** Those of 0076: Discord and Slack, which a bot uses with its own app, came with 0081. */
export const KEYLESS_76 = Object.freeze(KEYLESS_81.filter((k) => !['discord', 'slack'].includes(k.name)));
/** Those of 0052: web pages came with 0076. */
export const KEYLESS_52 = Object.freeze(KEYLESS_76.filter((k) => k.name !== 'pages'));
const keylessOf = (tools) => `(VALUES ${tools.map((k) => `('${k.name}', '${k.url}', ${k.lookUp})`).join(', ')}) k (name, url, look_up)`;

/** What a bot does with its own app, by the address that stands for it. */
const ACTS = Object.freeze(['slack', 'discord']);
export const OWN_APP_ROUTINES = Object.freeze(['bot_own_app_hold(uuid, uuid, text)']);
/** Migration 0082. The web program can't write these tables, so it can't lock a row in them by itself. */
export const ownAppHoldSql = () => `-- Does this bot's own app in that service work? If so it stays as it is until the transaction that asks is over: unlinking it, or finding it broken, waits for that.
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
`;
/** itsApp: one of those is turned on only while the bot's own app there works, since 0082. replace: they are there already. What pins their search path goes with that, so routineGrantsSql has to follow here too. */
export const botToolsSql = ({ tools = KEYLESS_TOOLS, replace = false, itsApp = true } = {}) => `-- The tools somebody has connected, and whether this bot of theirs has each one on. ready: which of the well-known ones that need no key it is. extra: is there
-- a ? in the address. approved: turned on while every call goes through the relay (0048). gen and access: they change with its key, and with its being turned on
-- or off (0019, 0020). Null for a bot that is not theirs.
${replace ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION bot_tools(p_user uuid, p_bot uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'host', c.host, 'ready', k.name, 'extra', strpos(c.url, '?') > 0, 'status', c.status,
      'on', bc.connection_id IS NOT NULL, 'approved', coalesce(bc.with_approval, false), 'gen', c.conn_gen, 'access', bc.access_gen) ORDER BY c.name, c.id)
    FROM connections c LEFT JOIN bot_connections bc ON bc.connection_id = c.id AND bc.bot_id = b.id
    LEFT JOIN ${keylessOf(tools)} ON k.url = c.url AND c.auth = 'none'
    WHERE c.user_id = b.user_id AND c.provider LIKE 'mcp:%'), '[]')
  FROM bots b JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL
  WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL;
$f$;
-- Turns them on and off as that form was sent, all or none, and writes what the owner's page writes (packages/connectors/src/connections.js: save, allow). p_relay: does
-- every call go through the relay. p_changes: [{ id, gen, access, on }], where gen and access are what the form showed, or [{ add }], the name of a well-known tool that
-- needs no key, to connect and turn on. done, or changed (one is not as the form showed it), full (no room for another) or gone, and then nothing is.
${replace ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION bot_tools_set(p_user uuid, p_bot uuid, p_relay boolean, p_changes jsonb) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a jsonb; v_known record; t record; v_id uuid; v_access bigint;${itsApp ? ' v_url text; v_its jsonb;' : ''}
BEGIN
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
${itsApp ? `  -- Before the bot, in the order bot_switches_set takes them.
  v_its := jsonb_build_object(${ACTS.map((s) => `'https://${s}.archie-look-up/', bot_own_app_hold(p_user, p_bot, '${s}')`).join(', ')});
` : ''}  PERFORM 1 FROM bots b WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  FOR a IN SELECT * FROM jsonb_array_elements(p_changes) LOOP
    IF a ? 'add' THEN
      SELECT * INTO v_known FROM ${keylessOf(tools)} WHERE k.name = a->>'add';
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      IF NOT v_known.look_up AND (SELECT count(*) FROM connections c WHERE c.user_id = p_user AND c.provider LIKE 'mcp:%'
          AND c.url NOT IN (${tools.filter((k) => k.lookUp).map((k) => `'${k.url}'`).join(', ')})) >= ${MOST_TOOLS} THEN
        RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'full';
      END IF;
      INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES (p_user, 'mcp:' || v_known.name, v_known.name, v_known.url, split_part(v_known.url, '/', 3), 'none', 'active')
        ON CONFLICT DO NOTHING RETURNING id INTO v_id;
      IF v_id IS NULL THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
${itsApp ? '      v_url := v_known.url;\n' : ''}    ELSE
      SELECT c.id, c.url, c.status, c.conn_gen INTO t FROM connections c WHERE c.id = (a->>'id')::uuid AND c.user_id = p_user AND c.provider LIKE 'mcp:%' FOR UPDATE;
      IF NOT FOUND OR t.status <> 'active' OR t.conn_gen IS DISTINCT FROM (a->>'gen')::bigint THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      v_id := t.id;
${itsApp ? '      v_url := t.url;\n' : ''}      v_access := (SELECT bc.access_gen FROM bot_connections bc WHERE bc.bot_id = p_bot AND bc.connection_id = v_id);
      IF v_access IS DISTINCT FROM (a->>'access')::bigint OR ((a->>'on')::boolean AND p_relay AND strpos(t.url, '?') > 0) THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
      IF NOT (a->>'on')::boolean THEN
        DELETE FROM bot_connections bc WHERE bc.user_id = p_user AND bc.bot_id = p_bot AND bc.connection_id = v_id;
        UPDATE connections c SET taken_off_at = clock_timestamp() WHERE c.id = v_id;
        CONTINUE;
      END IF;
    END IF;
${itsApp ? `    IF NOT (v_its->>v_url)::boolean THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed'; END IF;
` : ''}    UPDATE bots b SET had_tools = true WHERE b.id = p_bot AND NOT b.had_tools;
    INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES (p_user, p_bot, v_id, p_relay)
      ON CONFLICT (bot_id, connection_id) DO UPDATE SET with_approval = true WHERE EXCLUDED.with_approval AND NOT bot_connections.with_approval;
  END LOOP;
  RETURN 'done';
EXCEPTION WHEN SQLSTATE 'AR409' THEN RETURN SQLERRM;
END
$f$;
`;
