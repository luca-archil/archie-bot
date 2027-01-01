// "Don't ask again" on an approval card: for a while, one bot may make that one kind of call without a card (docs/architecture.md, "Connected tools").
//  - Only its owner's press on that card makes a rule, and the database makes it from the request it has stored: no program says what a rule covers.
//  - A rule only lets a call skip the card. It still gets a row of its own in tool_approvals and passes every other check, the last one right before it is sent.
//  - It ends by itself: after its days, or when the tool is signed in to again, moves, or is taken from the bot (access_gen and conn_gen never come back).
// Migration 0074 is built from this text, and a test keeps them equal.
import { EDITABLE, editableFields, THEIRS, THEIRS_ANY } from './edit-approvals.js';

/** day: how often one rule is used in a day (UTC). days: how long it may last, the first is what is offered. bot: how many one bot has at most. */
export const STANDING = Object.freeze({ day: 20, days: Object.freeze([30, 7, 1]), bot: 20 });

/** Calls that only read, whatever they ask for: the ones archie holds these tools to (LIMITS in packages/connectors/src/limits.js; a test keeps them equal), by the tool's host. */
export const READING = Object.freeze({
  'api.githubcopilot.com': ['issue_read', 'list_issues', 'search_issues', 'pull_request_read', 'list_pull_requests', 'search_pull_requests'],
  'mcp.notion.com': ['notion-search', 'notion-fetch'],
  'calendarmcp.googleapis.com': ['list_calendars', 'list_events', 'get_event', 'search_events', 'suggest_time'],
});

/**
 * What a rule made from this call covers, as the database works it out: 'reading', this call whatever it asks for; 'words', this call with other text in the
 * free fields; 'same', only exactly this call.
 * @param {{ host: string, url: string, tool: string, args: Record<string, unknown> }} call   @returns {{ covers: 'reading'|'words'|'same', free: string[] }}
 */
export function covered({ host, url, tool, args }) {
  if (Object.hasOwn(READING, host) && READING[host].includes(tool)) return { covers: 'reading', free: [] };
  const free = editableFields(url, tool).filter((name) => Object.hasOwn(args, name) && typeof args[name] === 'string');
  return { covers: free.length ? 'words' : 'same', free };
}

/** Tools that ask each time, whatever their owner would rather have: they were promised that when they connected Gmail, and a page opened by a bot that read mail could be told what is in it. */
const ASKS_74 = ['gmailmcp.googleapis.com', 'pages.archie-look-up'];
/** Discord and Slack too: a rule knows the tool's sign-in, not which app of the bot's acts there, so it would go on for the next app somebody links. */
export const ASKS_EACH_TIME = Object.freeze([...ASKS_74, 'discord.archie-look-up', 'slack.archie-look-up']);
/** What a call in Discord or Slack that can't be undone is asked as (packages/connectors/src/relay/platform.js): that asks each time too, wherever it is. */
export const FOR_GOOD = 'act_for_good';

/**
 * May a rule stand for this request (a: tool_approvals, or anything with its run_id, user_id and guest_id)? Its owner asked, nobody else reads the answer, no
 * other bot handed the work over, and neither the tool nor the call (tool: where its name stands) is one that asks each time. The kinds of run are listed, so a new kind asks until somebody decides otherwise. to_jsonb: handed_from is not a column everywhere yet.
 */
export const mayStand = (a, tool = `${a}.tool`) => `(${a}.guest_id IS NULL${tool ? `
      AND ${tool} <> '${FOR_GOOD}'` : ''}
      AND NOT EXISTS (SELECT 1 FROM connections e WHERE e.id = ${a}.connection_id AND e.host IN (${(tool ? ASKS_EACH_TIME : ASKS_74).map((h) => `'${h}'`).join(', ')}))
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = ${a}.run_id AND r.user_id = ${a}.user_id
      AND r.trigger_kind IN ('message', 'schedule', 'task', 'watch') AND to_jsonb(r)->>'handed_from' IS NULL
      AND (r.reply_to->'private' = 'true'::jsonb OR (coalesce(r.reply_to->>'externalUserId', '') <> '' AND coalesce(r.reply_to->>'channelId', '') = ''))))`;
/** Still the day (UTC) this call was counted on, by the clock: now() is when the transaction began, and it may have waited past midnight since. */
const countedToday = (a) => `(${a}.created_at AT TIME ZONE 'UTC')::date = (clock_timestamp() AT TIME ZONE 'UTC')::date`;
/** A call that went by a rule: is that rule still there and in time, and is it still the day (UTC) the call was counted on? One counted just before midnight is not sent after it, or a day could have more than its share. */
export const ruleStands = (a) => `(${countedToday(a)} AND EXISTS (SELECT 1 FROM standing_approvals s WHERE s.id = ${a}.rule_id AND s.user_id = ${a}.user_id AND s.bot_id = ${a}.bot_id AND s.connection_id = ${a}.connection_id AND s.tool = ${a}.tool AND s.expires_at > clock_timestamp()))`;
/** What the grant (g) is for still goes on, as the relay looks at it right before sending (LIVE and GOING in packages/connectors/src/relay). By the clock: the lock may have made it wait. */
const GOES_ON = `g.guest_id IS NULL AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > clock_timestamp())`;

export const STANDING_ROUTINES = Object.freeze(['standing_shape(jsonb, text[])', 'tool_approval_always(uuid, uuid, text, text, text, text, integer)',
  'use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text)', 'standing_goes(uuid, uuid, uuid, uuid, uuid, uuid, text, timestamp with time zone, timestamp with time zone)', 'sweep_standing_approvals()']);

/**
 * The two routines that ask whether a rule may stand. forGood: with what can't be undone left out, as since 0081. replace: they are there already, and what pins their
 * search path goes with that, so routineGrantsSql has to follow.
 */
export const mayStandSql = ({ forGood = true, replace = false, copies = false } = {}) => `-- Its owner's "don't ask again", on the card that waits: allows that request and makes the rule, both or neither. What it covers is worked out here, from the stored
-- request and the tool's own address. p_covers is what its owner was told: with anything else nothing happens. 'made'; 'many': this bot has too many already;
-- null: it doesn't wait any more, its run or its access is over, or no rule may stand for it.
${replace ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION tool_approval_always(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_covers text, p_days integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old tool_approvals; v_at record; v_args jsonb; v_free text[]; v_covers text; v_rule uuid;
BEGIN
  IF p_days IS NULL OR p_days NOT IN (${STANDING.days.join(', ')}) THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval
  SELECT a.* INTO old FROM tool_approvals a
    WHERE ${copies ? THEIRS_ANY : THEIRS}
      AND ${mayStand('a', forGood && 'a.tool')}
    FOR UPDATE;
  IF NOT FOUND OR old.expires_at <= clock_timestamp() THEN RETURN NULL; END IF;
  SELECT c.url, c.host, c.conn_gen, bc.access_gen INTO v_at FROM relay_grants g
    JOIN bots b ON b.id = g.bot_id AND b.deleted_at IS NULL
    JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
    WHERE g.id = old.grant_id AND g.user_id = old.user_id AND g.bot_id = old.bot_id AND g.connection_id = old.connection_id AND g.run_id = old.run_id
      AND ${GOES_ON};
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_args := old.args_json::jsonb;
  IF jsonb_typeof(v_args) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  v_free := ARRAY(SELECT f.name FROM jsonb_array_elements_text('${JSON.stringify(EDITABLE)}'::jsonb->v_at.url->old.tool) WITH ORDINALITY f (name, nr)
    WHERE jsonb_typeof(v_args->f.name) = 'string' ORDER BY f.nr);
  IF coalesce('${JSON.stringify(READING)}'::jsonb->v_at.host ? old.tool, false) THEN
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
        JOIN connections c ON c.id = s.connection_id AND c.conn_gen = s.conn_gen WHERE s.bot_id = old.bot_id AND s.expires_at > now()) >= ${STANDING.bot} THEN RETURN 'many'; END IF;
    INSERT INTO standing_approvals (user_id, bot_id, connection_id, access_gen, conn_gen, url, tool, covers, args, free, expires_at)
      VALUES (old.user_id, old.bot_id, old.connection_id, v_at.access_gen, v_at.conn_gen, v_at.url, old.tool, v_covers, v_args, v_free, now() + make_interval(days => p_days));
  END IF;
${copies ? `  -- Only now, with all of it: the card it was said on is the one that counts. If that one is no longer its owner's, the rule goes too (see the end).
  PERFORM tool_card_here(p_user, p_approval, p_surface, p_workspace, p_actor, NULL, NULL);
  UPDATE tool_approvals SET status = 'approved', decided_at = now() WHERE id = old.id AND card_surface = p_surface AND card_workspace = p_workspace AND card_actor = p_actor;
  IF NOT FOUND THEN RAISE data_exception; END IF;` : "  UPDATE tool_approvals SET status = 'approved', decided_at = now() WHERE id = old.id;"}
  RETURN 'made';
EXCEPTION WHEN data_exception THEN RETURN NULL; -- a text the database can't hold (a zero byte, half a letter): no rule for that call, its card still works
END
$f$;

-- A call a rule covers, put down as allowed without a card, and counted. Null: no rule covers it, so its owner is asked.
${replace ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION use_standing_approval(p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_grant uuid, p_tool text, p_args text, p_digest text, p_shown text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE v_rule uuid; v_made uuid; v_args jsonb; v_at timestamptz; v_day date;
BEGIN
  v_args := p_args::jsonb;
  IF jsonb_typeof(v_args) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0)); -- as ask_tool_approval: two calls never take the same last use
  SELECT s.id INTO v_rule FROM standing_approvals s
    JOIN relay_grants g ON g.id = p_grant AND g.user_id = s.user_id AND g.bot_id = s.bot_id AND g.run_id = p_run AND g.connection_id = s.connection_id
      AND ${GOES_ON}
    JOIN bots b ON b.id = s.bot_id AND b.deleted_at IS NULL
    JOIN bot_connections bc ON bc.bot_id = s.bot_id AND bc.connection_id = s.connection_id AND bc.user_id = s.user_id AND bc.access_gen = s.access_gen AND g.access_gen = s.access_gen
    JOIN connections c ON c.id = s.connection_id AND c.user_id = s.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.conn_gen = s.conn_gen AND c.url = s.url AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND g.conn_gen = s.conn_gen
    WHERE s.user_id = p_user AND s.bot_id = p_bot AND s.connection_id = p_conn AND s.tool = p_tool AND s.expires_at > clock_timestamp()
      AND (s.covers = 'reading' OR standing_shape(v_args, s.free) = s.args)
      AND ${mayStand('g', forGood && 'p_tool')}
    ORDER BY s.created_at LIMIT 1 FOR UPDATE OF s;
  IF v_rule IS NULL THEN RETURN NULL; END IF;
  -- The time once both locks are held, one for the count and for the row: the row goes out only on the day it was counted on. The count never goes back a day.
  v_at := clock_timestamp(); v_day := (v_at AT TIME ZONE 'UTC')::date;
  UPDATE standing_approvals s SET used_today = CASE WHEN s.used_on = v_day THEN s.used_today + 1 ELSE 1 END, used_on = v_day, used_total = s.used_total + 1, last_used_at = v_at
    WHERE s.id = v_rule AND s.expires_at > v_at AND (s.used_on IS NULL OR s.used_on < v_day OR (s.used_on = v_day AND s.used_today < ${STANDING.day}));
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, grant_id, tool, args_json, digest, created_at, expires_at, shown, status, decided_at, rule_id)
    VALUES (p_user, p_bot, p_run, p_conn, p_grant, p_tool, p_args, p_digest, v_at, v_at + interval '2 minutes', p_shown::jsonb, 'approved', v_at, v_rule)
    RETURNING id INTO v_made;
  RETURN v_made;
EXCEPTION WHEN data_exception THEN RETURN NULL;
END
$f$;
`;
export const MAY_STAND_ROUTINES = Object.freeze(STANDING_ROUTINES.slice(1, 3));

/** Migration 0074, as it was. */
export const standingSql = () => `-- What a bot may do without asking: one call, on one tool, for a while. Made only by tool_approval_always.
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

${mayStandSql({ forGood: false })}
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
      AND ${GOES_ON};
  RETURN FOUND AND v_rule.expires_at > clock_timestamp() AND p_until > clock_timestamp()
    AND (p_counted AT TIME ZONE 'UTC')::date = (clock_timestamp() AT TIME ZONE 'UTC')::date;
END
$f$;

-- Rules whose days are over go, with what they say. For the worker, which can't read them.
CREATE FUNCTION sweep_standing_approvals() RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  DELETE FROM standing_approvals WHERE expires_at <= now();
$f$;
`;
