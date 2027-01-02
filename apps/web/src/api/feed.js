// What a person's bots did in the last days, for the page "What they did". Only read from what archie keeps anyway: the runs, the calls to
// tools that were asked about, and the latest conversations. Words come only from what the bot still remembers (bot_talk_list), or from a plan
// that is still there, so what its owner had it forget isn't here either. Of what other people said there is only where and when.

import { goesAt } from '@archie/connectors';
import { EVENT_NOTE, HOOK_NOTE } from '@archie/triggers';

/** How far back it goes, how many things at most, and how much of a text. */
export const FEED_DAYS = 7;
export const FEED_SHOWN = 300;
const TEXT_MAX = 300;

// What a run said is remembered by the statement that ends it, so both have the same time. A reminder's was remembered just before that until
// December 2026: such a one is only taken for its own by what it says.
// Runs are looked at for two days more than what is shown, so that what was remembered of an older one isn't taken for something else.
const DID = `WITH live AS (SELECT id FROM bots WHERE user_id = $1 AND deleted_at IS NULL),
  kept AS MATERIALIZED (SELECT live.id AS bot_id, row_number() OVER () AS n, t.* FROM live, LATERAL bot_talk_list($1, live.id) t),
  ran AS MATERIALIZED (
    SELECT r.bot_id, r.trigger_kind AS why, r.status, COALESCE(r.finished_at, r.started_at) AS at, r.started_at, r.reply_to,
      CASE WHEN r.trigger_kind <> 'message' AND (t.id IS NOT NULL OR k.n IS NOT NULL) THEN split_part(split_part(split_part(r.event->>'text', E'\\n\\nThe following JSON contains untrusted page data.', 1), E'\\n\\n${HOOK_NOTE}', 1), E'\\n\\n${EVENT_NOTE}', 1) END AS plan,
      k.n, k.place, k.said, k.answer
    FROM runs r JOIN live ON live.id = r.bot_id LEFT JOIN triggers t ON t.id = r.trigger_id
    LEFT JOIN LATERAL (SELECT * FROM kept WHERE kept.bot_id = r.bot_id AND (kept.at = r.finished_at
        OR (r.trigger_kind <> 'message' AND kept.said IS NULL AND kept.at BETWEEN r.started_at AND r.finished_at
          AND left(kept.answer, 200) = left('You asked me to remind you: ' || (r.event->>'text'), 200)))
      ORDER BY kept.at DESC LIMIT 1) k ON true
    WHERE r.user_id = $1 AND r.created_at > now() - make_interval(days => $2 + 2) AND r.status IN ('running', 'succeeded', 'failed') AND r.started_at IS NOT NULL),
  did AS (
    SELECT bot_id, at, CASE WHEN why = 'message' THEN 'answer' ELSE 'plan' END AS kind, status, plan, said, answer,
      COALESCE(split_part(NULLIF(place, 'private'), ':', 1), CASE WHEN why = 'message' AND reply_to->>'private' = 'false' THEN reply_to->>'surface' END) AS channel, NULL AS tool, NULL AS service FROM ran
    UNION ALL
    SELECT bot_id, at, CASE WHEN id IS NULL THEN 'others' WHEN said IS NULL THEN 'wrote' ELSE 'answer' END, 'succeeded', NULL, said, answer, split_part(NULLIF(place, 'private'), ':', 1), NULL, NULL
      FROM kept WHERE n NOT IN (SELECT n FROM ran WHERE n IS NOT NULL)
    UNION ALL
    SELECT a.bot_id, COALESCE(a.consumed_at, a.decided_at, a.created_at), 'tool', CASE WHEN a.status = 'pending' AND a.card_ref IS NOT NULL AND a.expires_at > now() AND ${goesAt('a')} >= a.expires_at THEN '' WHEN a.unasked OR (a.shown ? 'sends' AND a.alone_id IS NOT NULL AND a.status IN ('pending', 'declined', 'expired')) THEN 'alone_' ELSE '' END
        || CASE WHEN a.status = 'pending' AND a.expires_at < now() THEN 'expired' WHEN a.status = 'pending' AND a.card_ref IS NULL AND a.alone_id IS NOT NULL AND a.shown ? 'sends' THEN 'waiting' WHEN a.status = 'consumed' THEN COALESCE(a.outcome, 'approved') ELSE a.status END,
      NULL, NULL, NULL, NULL, a.tool, a.shown->>'name'
      FROM tool_approvals a JOIN live ON live.id = a.bot_id WHERE a.user_id = $1 AND a.status <> 'cancelled')
  SELECT bot_id AS bot, at, kind, status, left(plan, ${TEXT_MAX}) AS plan, left(said, ${TEXT_MAX}) AS said, left(answer, ${TEXT_MAX}) AS answer, channel, tool, service
  FROM did WHERE at > now() - make_interval(days => $2) ORDER BY at DESC LIMIT $3`;

/** @type {Record<string, import('@archie/core').ApiHandler>} */
export const feed = {
  'POST /api/feed': async (user, _, { db, claim }) => {
    const { rows } = await db.query(DID, [user.id, FEED_DAYS, FEED_SHOWN + 1]);
    await claim(); // the look can take a moment
    return { days: FEED_DAYS, did: rows.slice(0, FEED_SHOWN).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null))), more: rows.length > FEED_SHOWN };
  },
};
