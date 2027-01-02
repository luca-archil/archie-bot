// A bot its owner lets work on its own: its calls go without an Allow. Off until they turn it on, one bot at a time (docs/architecture.md, "Connected tools").
//  - What sends something to somebody, or gives somebody access, is shown to them first, with Stop and Send now: it goes by itself once the card has been out for a minute. Without a card that
//    is out it never goes.
//  - What can't be undone still asks, except for the two that only send (FINAL_SENDS). So does everything in a run that didn't begin with the owner's own message or schedule, that another bot
//    handed over, or whose bot can know something of their mail. The relay says which of these a call is (byItself in packages/connectors/src/relay/works-alone.js); what only the database can know is asked here.
//  - Each time it is turned on is another row, with an id of its own. What was let through under one that is gone never goes, also when it is on again.
// Migration 0099 is built from this text, and a test keeps them equal.
import { lockAll } from './rule-pass.js';
import { routineGrantsSql } from './runtime.js';
import { ASKS_EACH_TIME, FOR_GOOD } from './standing-approvals.js';
import { NOTE_MAIL } from './tool-notes.js';

/** countMs: how long the card is out before the call goes by itself. day: calls of one bot in a day (UTC), and after those it asks again. */
export const ALONE = Object.freeze({ countMs: 60_000, day: 50 });
/** These can't be undone, but all they do is send: they get the minute, where every other such call waits for an Allow. */
export const FINAL_SENDS = Object.freeze(['crosspost_message', 'chat.postEphemeral']);
export const ALONE_ROUTINES = Object.freeze(['bot_alone_set(uuid, uuid, boolean)', 'use_alone(uuid, uuid, uuid, uuid, uuid, text, text, text, text, boolean, integer, integer, integer)', 'alone_goes(uuid, uuid, uuid, uuid, uuid, uuid, timestamp with time zone)']);

/** Is the one this call (a: tool_approvals) went under still on? */
export const aloneStands = (a) => `EXISTS (SELECT 1 FROM bot_alone s WHERE s.id = ${a}.alone_id AND s.bot_id = ${a}.bot_id)`;

const quoted = (names) => names.map((n) => `'${n}'`).join(', ');
/** Gmail, and a page opened by a bot that has it: those promise to ask each time. */
const NEVER = ASKS_EACH_TIME.filter((h) => !/^(?:discord|slack)\./.test(h));
const APPS = ASKS_EACH_TIME.filter((h) => /^(?:discord|slack)\./.test(h));
/** All a call needs, as it is now and by the clock: a lock may have made it wait. s: bot_alone. */
const MAY = `JOIN bots b ON b.id = s.bot_id AND b.user_id = p_user AND b.deleted_at IS NULL
    JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL AND u.paused_at IS NULL
    JOIN relay_grants g ON g.id = p_grant AND g.user_id = p_user AND g.bot_id = b.id AND g.run_id = p_run AND g.connection_id = p_conn AND g.guest_id IS NULL AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
    JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
      AND c.host NOT IN (${quoted(NEVER)})
    JOIN runs r ON r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > clock_timestamp() AND r.stop_asked_at IS NULL
      AND r.trigger_kind IN ('message', 'schedule') AND r.handed_from IS NULL`;
const MAIL = `(SELECT ${NOTE_MAIL} FROM (SELECT p_run AS run_id, p_user AS user_id, p_bot AS bot_id) a)`;

/** Migration 0099. */
export const worksAloneSql = () => `${lockAll(['LOCK TABLE bots, tool_approvals IN SHARE ROW EXCLUSIVE MODE;'])}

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
    ${MAY}
    WHERE s.bot_id = p_bot
      AND (p_tool <> '${FOR_GOOD}' OR (p_counts AND c.host IN (${quoted(APPS)}) AND coalesce(p_args::jsonb->>'action' IN (${quoted(FINAL_SENDS)}), false)))
      -- Where others read what comes back: only a change in its own app, or with the countdown what a connected tool adds. Never a look.
      AND ((p_counts AND (p_tool = '${FOR_GOOD}' OR c.host NOT IN (${quoted(APPS)}))) OR (p_tool = 'act' AND c.host IN (${quoted(APPS)})) OR r.reply_to->'private' = 'true'::jsonb OR (coalesce(r.reply_to->>'externalUserId', '') <> '' AND coalesce(r.reply_to->>'channelId', '') = ''))
    FOR SHARE OF s;
  IF v_alone IS NULL OR ${MAIL} THEN RETURN NULL; END IF;
  v_at := clock_timestamp();
  IF (SELECT count(*) FROM tool_approvals a WHERE a.bot_id = p_bot AND a.alone_id IS NOT NULL AND (a.created_at AT TIME ZONE 'UTC')::date = (v_at AT TIME ZONE 'UTC')::date) >= ${ALONE.day} THEN RETURN NULL; END IF;
  IF p_counts THEN
    v_made := ask_tool_approval(p_user, p_bot, p_run, p_conn, p_grant, p_tool, p_args, p_digest, p_wait_ms, p_shown, p_max_user, p_max_bot);
    UPDATE tool_approvals SET alone_id = v_alone, shown = shown || '{"sends": ${ALONE.countMs}}' WHERE id = v_made;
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
    ${MAY}
    WHERE s.id = p_alone AND s.bot_id = p_bot;
  RETURN FOUND AND NOT ${MAIL} AND p_until > clock_timestamp();
END
$f$;

${routineGrantsSql(ALONE_ROUTINES)}`;

/** Undoing it. The version before asks for each of these again. What waits with a card that says it goes by itself ends, so that card is closed. */
export const worksAloneUndoSql = () => `${lockAll(['LOCK TABLE bots, tool_approvals, bot_alone IN ACCESS EXCLUSIVE MODE;'])}
UPDATE tool_approvals SET status = 'cancelled' WHERE alone_id IS NOT NULL AND status IN ('pending', 'approved');
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_unasked_check, DROP COLUMN alone_id, DROP COLUMN unasked;
DROP FUNCTION bot_alone_set(uuid, uuid, boolean);
DROP FUNCTION use_alone(uuid, uuid, uuid, uuid, uuid, text, text, text, text, boolean, integer, integer, integer);
DROP FUNCTION alone_goes(uuid, uuid, uuid, uuid, uuid, uuid, timestamptz);
DROP TABLE bot_alone;
`;
