// Search in what a person said with their bots, for the page. It only reads what is kept anyway, for as long as that is kept: the latest exchanges
// (bot_talk_search, which gives a person only their own: what others wrote can't even be found) and, for whoever chats on this page, that chat.
// No bot is woken, and what was looked for is kept nowhere.
import { TALK_LIMITS } from '@archie/db';
import { Refused } from '../onboarding.js';

/** How long what is looked for may be, how many words, how many finds are shown, and how much of a long text comes with one. */
export const SEARCH = Object.freeze({ text: 100, words: 10, shown: 50, part: 2000 });

/** Of a long text the part around the first of the words that it has: of an exchange, one side can have some and the other the rest. */
const part = (text) => `(SELECT CASE WHEN o.start > 1 THEN '…' ELSE '' END || substr(${text}, o.start, ${SEARCH.part}) || CASE WHEN char_length(${text}) >= o.start + ${SEARCH.part} THEN '…' ELSE '' END
      FROM (SELECT greatest(1, (SELECT strpos(lower(${text}), lower(w)) FROM unnest($2::text[]) WITH ORDINALITY x (w, n) WHERE strpos(lower(${text}), lower(w)) > 0 ORDER BY n LIMIT 1) - 200) AS start) o)`;

// $3: they may chat on this page. If not, nothing that was said there is found, neither the chat's own messages nor what the bot remembers of it.
// If so, an exchange that was found and was said there is in both, and its messages are left out: the last ones before it was kept that say just the same.
// One as long as is ever kept, now or before long ones were, may have been cut short (keep in apps/worker/src/talk.js). Which message it was can't be told then, so both are found.
const FOUND = `WITH talks AS MATERIALIZED (SELECT * FROM bot_talk_search($1, $2::text[]) WHERE $3 OR NOT page),
  copies AS MATERIALIZED (SELECT (SELECT max(m.id) FROM page_messages m WHERE m.user_id = $1 AND m.bot_id = t.bot AND m.mine = o.mine
      AND m.created_at BETWEEN t.at - interval '1 day' AND t.at + interval '1 minute' AND char_length(o.text) NOT IN (${TALK_LIMITS.part}, ${TALK_LIMITS.text}) AND btrim(m.text) = btrim(o.text)) AS id
    FROM talks t, LATERAL (VALUES (true, t.said), (false, t.answer)) o (mine, text) WHERE t.page),
  chats AS (SELECT m.bot_id AS bot, m.created_at AS at, m.mine,
      ${part('m.text')} AS text
    FROM page_messages m JOIN bots b ON b.id = m.bot_id AND b.user_id = $1 AND b.deleted_at IS NULL
    WHERE $3 AND m.user_id = $1 AND m.buttons = '[]' AND NOT EXISTS (SELECT 1 FROM unnest($2::text[]) w WHERE strpos(lower(m.text), lower(w)) = 0)
      AND NOT EXISTS (SELECT 1 FROM copies c WHERE c.id = m.id))
  SELECT bot, at, split_part(NULLIF(place, 'private'), ':', 1) AS channel, page AS here, ${part('said')} AS said, ${part('answer')} AS answer FROM talks
  UNION ALL SELECT bot, at, NULL, true, CASE WHEN mine THEN text END, CASE WHEN NOT mine THEN text END FROM chats
  ORDER BY at DESC LIMIT ${SEARCH.shown + 1}`;

/** @type {Record<string, import('@archie/core').ApiHandler>} */
export const search = {
  /**
   * What was said with their bots that has all these words, newest first. channel: the chat service, if it was in a channel there; here: in the chat on this page.
   * said: what they wrote; answer: what the bot did. more: there are older ones too.
   */
  'POST /api/search': async (user, { text }, { db, claim, pageChat, allowed }) => {
    const asked = typeof text === 'string' ? text.replaceAll('\0', '').trim() : '';
    if (!asked) throw new Refused('bad_field');
    const words = [...new Set(asked.split(/\s+/))];
    if (asked.length > SEARCH.text || words.length > SEARCH.words) throw new Refused('search_too_long');
    const mayChat = async () => !!pageChat && await allowed({ surface: 'web', externalUserId: user.id }); // as in api/chat.js
    const look = async (chats) => (await db.query(FOUND, [user.id, words, chats])).rows;
    let rows = await look(await mayChat());
    if (rows.some((r) => r.here) && !await mayChat()) rows = await look(false); // the look can take a moment, and so can what comes before it
    await claim();
    return { found: rows.slice(0, SEARCH.shown).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null && v !== false))), more: rows.length > SEARCH.shown };
  },
};
