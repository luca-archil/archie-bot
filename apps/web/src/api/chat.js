// The owner's chat with their bots on this page: what they write here is taken in by the gateway like a message from Slack or Discord (page-chat.js).
// Only for whoever this archie belongs to, and only while ARCHIE_PAGE_CHAT is on.
import { PAGE_CHAT } from '@archie/db';
import { Refused } from '../onboarding.js';

/** How many messages the page gets when it opens a chat, and how many of the owner's may wait to be taken in. */
const FIRST = 100;
const WAITING = 10;
const isId = (v) => typeof v === 'string' && /^\d{1,18}$/.test(v);

/** One at a time for an account: what is counted below stays as it was until the transaction is over. */
const inTurn = (tx, user) => tx.query("SELECT pg_advisory_xact_lock(hashtextextended('page_chat:' || $1::text, 0))", [user.id]);
/** Asked for every request, in the transaction that writes something: throws unless this is the owner, who may chat here and is still signed in. */
async function owner(tx, user, { claim, pageChat, allowed }) {
  if (!pageChat) throw new Refused('chat_off');
  await claim(tx);
  if (!await allowed({ surface: 'web', externalUserId: user.id }, tx)) throw new Refused('owner_only');
}
/** One of theirs, by its id. */
async function botOf(tx, user, id) {
  const { rows: [bot] } = typeof id === 'string' ? await tx.query('SELECT id FROM bots WHERE user_id = $1 AND id::text = $2 AND deleted_at IS NULL', [user.id, id]) : { rows: [] };
  if (!bot) throw new Refused('no_such_bot');
  return bot.id;
}

/** @type {Record<string, import('@archie/core').ApiHandler>} */
export const chat = {
  /**
   * One bot's chat: what was said with it, and what archie itself said (bot: null), oldest first. since: what the last answer gave, for only what is new or has changed.
   * whole: the messages are the newest ones there are, instead of all that the page has: the first time, and when more has changed than fits in one answer.
   * waiting: something is still to be answered there. doing: what the bot is at just now, one of STEPS (@archie/core), or 'asks': a question of its waits for the owner's yes. null: not known.
   */
  'POST /api/chat': (user, { bot, since }, o) => o.db.transaction(async (tx) => {
    if (since !== undefined && (typeof since !== 'string' || Number.isNaN(Date.parse(since)))) throw new Refused('bad_field');
    // The first time, the owner's account gets this page as one more place to chat. people_owner says whose archie this is: nobody else ever gets one.
    if (since === undefined && o.pageChat) {
      await o.claim(tx);
      await tx.query(`INSERT INTO identities (user_id, surface, workspace_id, external_user_id) SELECT o.id, 'web', '', o.id::text FROM people_owner('') o WHERE o.id = $1 ON CONFLICT DO NOTHING`, [user.id]);
    }
    await owner(tx, user, o);
    const id = await botOf(tx, user, bot);
    const read = async (from, limit) => (await tx.query(`SELECT m.id::text AS id, m.bot_id AS bot, m.mine, m.text, m.buttons, m.look, m.created_at AS at FROM (
        SELECT * FROM page_messages WHERE user_id = $1 AND (bot_id = $2 OR bot_id IS NULL) AND ($3::timestamptz IS NULL OR changed_at > $3::timestamptz - interval '10 seconds')
        ORDER BY id DESC LIMIT ${limit}) m ORDER BY m.id`, [user.id, id, from])).rows;
    const changed = since === undefined ? null : await read(since, FIRST + 1);
    const whole = !changed || changed.length > FIRST;
    const messages = whole ? await read(null, FIRST) : changed;
    const { rows: [now] } = await tx.query(`SELECT now() AS since,
        EXISTS (SELECT 1 FROM page_inbox i JOIN page_messages m ON m.id = i.message_id WHERE m.user_id = $1 AND m.bot_id = $2)
        OR EXISTS (SELECT 1 FROM runs WHERE user_id = $1 AND bot_id = $2 AND status IN ('queued', 'running') AND reply_to->>'surface' = 'web') AS waiting,
        (SELECT CASE WHEN EXISTS (SELECT 1 FROM tool_approvals a WHERE a.run_id = r.id AND a.status = 'pending' AND a.expires_at > now() AND a.card_ref IS NOT NULL) THEN 'asks' ELSE r.doing END
          FROM runs r WHERE r.user_id = $1 AND r.bot_id = $2 AND r.status = 'running' AND r.reply_to->>'surface' = 'web' ORDER BY r.created_at LIMIT 1) AS doing`, [user.id, id]);
    return { messages, whole, ...now };
  }),

  'POST /api/chat/send': (user, { bot, text }, o) => o.db.transaction(async (tx) => {
    const said = typeof text === 'string' ? text.replaceAll('\0', '').trim() : '';
    if (!said) throw new Refused('bad_field');
    if (said.length > PAGE_CHAT.said) throw new Refused('too_long');
    await inTurn(tx, user);
    await owner(tx, user, o);
    const id = await botOf(tx, user, bot);
    const { rows: [waiting] } = await tx.query('SELECT count(*)::int AS n FROM page_inbox i JOIN page_messages m ON m.id = i.message_id WHERE m.user_id = $1', [user.id]);
    if (waiting.n >= WAITING) throw new Refused('too_many_waiting');
    const { rows: [made] } = await tx.query('INSERT INTO page_messages (user_id, bot_id, mine, text) VALUES ($1, $2, true, $3) RETURNING id::text AS id', [user.id, id, said]);
    await tx.query('INSERT INTO page_inbox (message_id) VALUES ($1)', [made.id]);
    return { id: made.id };
  }),

  /** A button on a card. Whether it still counts, and what it does, is for whoever made the card: this only says that the owner pressed it. */
  'POST /api/chat/press': (user, { message, action }, o) => o.db.transaction(async (tx) => {
    if (!isId(message) || typeof action !== 'string') throw new Refused('bad_field');
    await owner(tx, user, o);
    const { rows: [there] } = await tx.query(`SELECT id FROM page_messages WHERE id = $1 AND user_id = $2 AND NOT mine
      AND buttons @> jsonb_build_array(jsonb_build_object('action', $3::text))`, [message, user.id, action.replaceAll('\0', '')]);
    if (!there) throw new Refused('no_such_button');
    await tx.query('INSERT INTO page_inbox (message_id, action) VALUES ($1, $2) ON CONFLICT (message_id) WHERE action IS NOT NULL DO NOTHING', [there.id, action])
      .catch((err) => { throw err.code === '23503' ? new Refused('no_such_button') : err; }); // the old card was deleted just now (page_messages_sweep)
    return {};
  }),
};
