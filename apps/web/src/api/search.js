// Search in what a person said with their bots, for the page. It only reads what is kept anyway, for as long as that is kept: the latest exchanges
// (bot_talk_list, which gives a person only their own: what others wrote can't even be found) and, for whoever chats on this page, that chat.
// No bot is woken, and what was looked for is kept nowhere.
import { Refused } from '../onboarding.js';

/** How long the words to look for may be, how many of them count, how many finds are shown, and how much of a long text comes with one. */
export const SEARCH = Object.freeze({ text: 100, words: 10, shown: 50, part: 2000 });

// Every word has to be there, in what they wrote or in the answer. strpos: nothing in a word has a meaning of its own, as it would in a pattern.
// An exchange on this page is in both: the chat's own message is left out where the exchange was found (the beginning is compared, as the long ones are cut).
const has = (text) => `NOT EXISTS (SELECT 1 FROM unnest($2::text[]) w WHERE strpos(lower(${text}), lower(w)) = 0)`;
const FOUND = `WITH live AS (SELECT id FROM bots WHERE user_id = $1 AND deleted_at IS NULL),
  talks AS MATERIALIZED (SELECT live.id AS bot, t.at, t.place, t.said, t.answer FROM live, LATERAL bot_talk_list($1, live.id) t
    WHERE t.id IS NOT NULL AND ${has("concat_ws(E'\\n', t.said, t.answer)")}),
  chats AS (SELECT m.bot_id AS bot, m.created_at AS at, m.mine,
      CASE WHEN o.start > 1 THEN '…' ELSE '' END || substr(m.text, o.start, ${SEARCH.part}) || CASE WHEN char_length(m.text) >= o.start + ${SEARCH.part} THEN '…' ELSE '' END AS text
    FROM page_messages m JOIN live ON live.id = m.bot_id, LATERAL (SELECT greatest(1, strpos(lower(m.text), lower(($2::text[])[1])) - 200) AS start) o
    WHERE $3 AND m.user_id = $1 AND m.buttons = '[]' AND ${has('m.text')}
      AND NOT EXISTS (SELECT 1 FROM talks t WHERE t.bot = m.bot_id AND t.place = 'private' AND m.created_at BETWEEN t.at - interval '1 day' AND t.at + interval '1 day'
        AND left(btrim(m.text), 200) = left(btrim(CASE WHEN m.mine THEN t.said ELSE t.answer END), 200)))
  SELECT bot, at, split_part(NULLIF(place, 'private'), ':', 1) AS channel, false AS here, said, answer FROM talks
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
    if (asked.length > SEARCH.text) throw new Refused('search_too_long');
    const chats = !!pageChat && await allowed({ surface: 'web', externalUserId: user.id }); // as in api/chat.js: who can't open that chat doesn't find it either
    const { rows } = await db.query(FOUND, [user.id, [...new Set(asked.split(/\s+/))].slice(0, SEARCH.words), chats]);
    await claim(); // the look can take a moment
    return { found: rows.slice(0, SEARCH.shown).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null && v !== false))), more: rows.length > SEARCH.shown };
  },
};
