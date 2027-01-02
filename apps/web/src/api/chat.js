// The owner's chat with their bots on this page: what they write here is taken in by the gateway like a message from Slack or Discord (page-chat.js).
// Only for whoever this archie belongs to, and only while ARCHIE_PAGE_CHAT is on.
import { randomUUID } from 'node:crypto';
import { tidyPage } from '../../public/chat.js';
import { changeCall, changesOf, closedText, goesAt, HOW_ALONE, HOW_LONG, openCall, openStanding, standFor } from '@archie/connectors';
import { FILE_LIMITS, sentFiles } from '@archie/core';
import { askedBy, ASKED_AGAIN, askStop, PAGE_CHAT } from '@archie/db';
import { askedCardOver } from '@archie/triggers';
import { Refused } from '../onboarding.js';
import { isCommand } from '../page-chat.js';

/** How many messages the page gets when it opens a chat, and how many of the owner's may wait to be taken in. */
const FIRST = 100;
const WAITING = 10;
/** How much there may be in page_files, all together. */
const KEPT = 3 * FILE_LIMITS.all;
const isId = (v) => typeof v === 'string' && /^\d{1,18}$/.test(v);

/** The most a message may be without what is in its files: with a web page sent along, up to PAGE_CHAT.page characters, each at most six bytes. */
export const LINE_MAX = 192 * 1024;
/** And with it. */
export const FILES_BODY_MAX = FILE_LIMITS.all + LINE_MAX;
/** A message with files: a line of JSON, { bot, text, page?, files: [{ name, type, size }] }, then what is in them, one after another. Null if it is anything else. The files are views of body. */
export function unpack(body) {
  const end = body.subarray(0, LINE_MAX).indexOf('\n');
  let said;
  try { said = JSON.parse(body.toString('utf8', 0, Math.max(0, end))); } catch { return null; }
  if (!said || !Array.isArray(said.files) || said.files.some((f) => !Number.isSafeInteger(f?.size) || f.size < 0)) return null;
  if (said.files.length > FILE_LIMITS.count) throw new Refused('too_many_files');
  let at = end + 1;
  const files = said.files.map(({ name, type, size }) => ({ name, type, bytes: body.subarray(at, at += size) }));
  return at === body.length ? { ...said, files } : null;
}

/** One at a time for an account: what is counted below stays as it was until the transaction is over. */
const inTurn = (tx, user) => tx.query("SELECT pg_advisory_xact_lock(hashtextextended('page_chat:' || $1::text, 0))", [user.id]);
/** Asked for every request, in the transaction that writes something: throws unless this is the owner, who may chat here and is still signed in. */
async function owner(tx, user, { claim, pageChat, allowed }) {
  if (!pageChat) throw new Refused('chat_off');
  await claim(tx);
  if (!await allowed({ surface: 'web', externalUserId: user.id }, tx)) throw new Refused('owner_only');
}
/** A web page sent along with a message, from the browser extension. */
function pageOf(page) {
  if (page === undefined || page === null) return null;
  const tidy = tidyPage(page);
  if (!tidy) throw new Refused('bad_field');
  return tidy;
}
/** One of theirs, by its id. */
async function botOf(tx, user, id) {
  const { rows: [bot] } = typeof id === 'string' ? await tx.query('SELECT id FROM bots WHERE user_id = $1 AND id::text = $2 AND deleted_at IS NULL', [user.id, id]) : { rows: [] };
  if (!bot) throw new Refused('no_such_bot');
  return bot.id;
}

/**
 * The page gets what a card asks only as long as it can be answered: after that how it ended, also while the worker has yet to write that on it.
 * goes: of a request that goes by itself, once a card of it is out: in how many milliseconds (goesAt in packages/connectors/src/relay/approvals.js). false: it won't any more, as its card came too late, but can still be answered.
 */
async function onlyOpen(tx, user, messages) {
  const ids = { tool: [], wake: [] };
  for (const m of messages) { const by = askedBy(m.buttons); if (by) ids[by.kind].push(by.id); }
  const now = (a) => `CASE WHEN ${a}.status = 'pending' AND ${a}.expires_at <= now() THEN 'expired' ELSE ${a}.status END AS status`;
  // Where it can be answered, as the press checks it. One that is out but not noted down yet: null.
  const card = "CASE WHEN a.card_ref IS NOT NULL THEN ARRAY[concat(a.card_surface, ':', a.card_ref->>'messageId')] END";
  const cards = (others, of) => `CASE WHEN a.card_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${others} c WHERE c.${of} = a.id AND c.surface = 'web' AND c.ref IS NULL AND c.tries > 0)
    THEN ${card} || ARRAY(SELECT concat(c.surface, ':', c.ref->>'messageId') FROM ${others} c WHERE c.${of} = a.id AND c.ref IS NOT NULL) END`;
  const found = async (list, sql) => new Map(list.length ? (await tx.query(sql, [user.id, list])).rows.map((r) => [r.id, r]) : []);
  const asked = {
    tool: await found(ids.tool, `SELECT a.id, ${now('a')}, ${cards('tool_cards', 'approval_id')} AS card, a.outcome, a.changed_to IS NOT NULL AS changed, ${HOW_ALONE},
      CASE WHEN a.alone_id IS NOT NULL AND a.shown ? 'sends' AND a.card_ref IS NOT NULL THEN ${goesAt('a')} < a.expires_at END AS alone, GREATEST(0, extract(epoch FROM ${goesAt('a')} - now()) * 1000)::int AS goes
      FROM tool_approvals a WHERE a.user_id = $1 AND a.id = ANY ($2::uuid[])`),
    wake: await found(ids.wake, `SELECT a.id, ${now('a')}, ${cards('asked_cards', 'asked_id')} AS card, a.says, a.suggests, a.suggests IS NOT NULL AND NOT EXISTS (SELECT 1 FROM suggestions g WHERE g.user_id = a.user_id AND g.enabled) AS stopped, b.name AS bot FROM asked_changes a JOIN bots b ON b.id = a.bot_id WHERE a.user_id = $1 AND a.id = ANY ($2::uuid[])`),
  };
  return messages.map((m) => {
    const by = askedBy(m.buttons);
    const is = by && asked[by.kind].get(by.id);
    const open = is?.status === 'pending';
    if (!by || open && (is.card === null || is.card.includes(`web:${m.id}`))) return typeof is?.alone === 'boolean' ? { ...m, goes: is.alone && is.goes } : m; // null: it may be in a moment
    return { ...m, text: open ? ASKED_AGAIN : (by.kind === 'tool' ? closedText : askedCardOver)(is ?? {}), buttons: [], look: null };
  });
}

const OPENS = /^tool:(edit|always):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
/** The request a card of theirs asks about, for a button that opens something first: what to ask with, and what `open` makes of it. */
async function opened(tx, user, { message, action }, o, button, open) {
  const [, which, id] = (typeof action === 'string' && OPENS.exec(action)) || [];
  if (!isId(message) || which !== button) throw new Refused('bad_field');
  await owner(tx, user, o);
  const who = { userId: user.id, id, surface: 'web', workspaceId: '', actor: user.id };
  const asks = await open(tx, { ...who, message: { channelId: user.id, messageId: message } });
  if (!asks) throw new Refused('no_such_button');
  return { who, asks };
}
/** For its owner to change the text of. */
async function toEdit(tx, user, body, o) {
  const to = await opened(tx, user, body, o, 'edit', openCall);
  if (!to.asks.fields.length) throw new Refused('no_such_button');
  return to;
}

/** @type {Record<string, import('@archie/core').ApiHandler>} */
export const chat = {
  /**
   * One bot's chat: what was said with it, and what archie itself said (bot: null), oldest first. since: what the last answer gave, for only what is new or has changed.
   * whole: the messages are the newest ones there are, instead of all that the page has: the first time, and when more has changed than fits in one answer.
   * waiting: something is still to be answered there; not what only starts once their bots are turned back on. paused: they are all paused. doing: what the bot is at just now, one of STEPS (@archie/core), 'asks': a question of its waits for the owner's yes, or 'sends': it goes by itself unless they stop it. null: not known.
   * run: what it works on, or will next, to stop it. stopping: that was asked already.
   * goesOn: the next message goes on with the conversation. Not after an answer from channels or a practice run, say: the bot then doesn't have what it answered.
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
    const read = async (from, limit) => (await tx.query(`SELECT m.id::text AS id, m.bot_id AS bot, m.mine, m.text, m.files, m.buttons, m.look, m.page - 'text' AS page, m.created_at AS at FROM (
        SELECT * FROM page_messages WHERE user_id = $1 AND (bot_id = $2 OR bot_id IS NULL) AND ($3::timestamptz IS NULL OR changed_at > $3::timestamptz - interval '10 seconds' OR (buttons <> '[]' AND buttons->0->>'action' NOT LIKE 'remind:%'))
        ORDER BY id DESC LIMIT ${limit}) m ORDER BY m.id`, [user.id, id, from])).rows;
    // A card with buttons comes every time: its question can be over before the card itself has changed. A reminder's buttons ask nothing that can be over.
    const changed = since === undefined ? null : await read(since, FIRST + 1);
    const whole = !changed || changed.length > FIRST;
    const messages = await onlyOpen(tx, user, whole ? await read(null, FIRST) : changed);
    const { rows: [now] } = await tx.query(`SELECT now() AS since,
        EXISTS (SELECT 1 FROM page_inbox i JOIN page_messages m ON m.id = i.message_id WHERE m.user_id = $1 AND (m.bot_id = $2 OR m.bot_id IS NULL))
        OR EXISTS (SELECT 1 FROM runs WHERE user_id = $1 AND bot_id = $2 AND (status = 'running' OR status = 'queued' AND NOT p.paused) AND reply_to->>'surface' = 'web') AS waiting,
        p.paused,
        (SELECT coalesce((SELECT CASE WHEN count(*) = 0 THEN NULL WHEN bool_and(a.alone_id IS NOT NULL AND a.shown ? 'sends' AND ${goesAt('a')} < a.expires_at) THEN 'sends' ELSE 'asks' END FROM tool_approvals a WHERE a.run_id = r.id AND a.status = 'pending' AND a.expires_at > now() AND a.card_ref IS NOT NULL), r.doing)
          FROM runs r WHERE r.user_id = $1 AND r.bot_id = $2 AND r.status = 'running' AND r.reply_to->>'surface' = 'web' ORDER BY r.created_at LIMIT 1) AS doing,
        EXISTS (SELECT 1 FROM threads WHERE surface = 'web' AND workspace_id = '' AND channel_id = $1::text AND thread_id = $2::text AND user_id = $1 AND bot_id = $2 AND session_id IS NOT NULL)
        AND (SELECT r.event->>'kind' FROM runs r WHERE r.user_id = $1 AND r.bot_id = $2 AND r.reply_to->>'surface' = 'web' ORDER BY r.created_at DESC LIMIT 1) IS DISTINCT FROM 'practice' AS "goesOn"
      FROM (SELECT paused_at IS NOT NULL AS paused FROM users WHERE id = $1) p`, [user.id, id]);
    const { rows: [run] } = await tx.query(`SELECT id AS run, stop_asked_at IS NOT NULL AS stopping FROM runs WHERE user_id = $1 AND bot_id = $2 AND status IN ('queued', 'running') AND reply_to->>'surface' = 'web'
      ORDER BY status = 'running' DESC, created_at, id LIMIT 1`, [user.id, id]);
    return { messages, whole, ...now, run: run?.run ?? null, stopping: run?.stopping ?? false };
  }),

  /** page: a web page to go along with it (pageOf). */
  /** files: from unpack(), [{ name, type, bytes }]. In a message without them there is no such thing. */
  'POST /api/chat/send': (user, { bot, text, page, files = [] }, o) => o.db.transaction(async (tx) => {
    const said = typeof text === 'string' ? text.replaceAll('\0', '').trim() : '';
    if (!Array.isArray(files) || !files.every((f) => Buffer.isBuffer(f?.bytes)) || (!said && !files.length)) throw new Refused('bad_field');
    if (files.length > FILE_LIMITS.count) throw new Refused('too_many_files');
    const size = files.reduce((n, f) => n + f.bytes.length, 0);
    if (size > FILE_LIMITS.all || files.some((f) => f.bytes.length > FILE_LIMITS.bytes)) throw new Refused('files_too_big');
    if (said.length > PAGE_CHAT.said) throw new Refused('too_long');
    const along = pageOf(page);
    await inTurn(tx, user);
    await owner(tx, user, o);
    const id = await botOf(tx, user, bot);
    // Said here and not only when it is taken in, which can be after they are turned back on. Under the lock that pausing takes.
    const { rows: [{ paused_at: paused }] } = await tx.query('SELECT paused_at FROM users WHERE id = $1 FOR SHARE', [user.id]);
    if (paused && !isCommand(said)) throw new Refused('paused');
    const { rows: [waiting] } = await tx.query('SELECT count(*)::int AS n FROM page_inbox i JOIN page_messages m ON m.id = i.message_id WHERE m.user_id = $1', [user.id]);
    if (waiting.n >= WAITING) throw new Refused('too_many_waiting');
    if (files.length) {
      const { rows: [kept] } = await tx.query('SELECT page_files_size()::float8 AS n');
      if (kept.n + size > KEPT) throw new Refused('files_waiting');
    }
    const about = sentFiles(files.map(({ name, type, bytes }) => ({ id: randomUUID(), name, type, size: bytes.length })));
    // changed_at: files take a moment to arrive here, and the page asks for what is newer than its last look.
    const { rows: [made] } = await tx.query('INSERT INTO page_messages (user_id, bot_id, mine, text, files, page, changed_at) VALUES ($1, $2, true, $3, $4, $5, clock_timestamp()) RETURNING id::text AS id',
      [user.id, id, said, JSON.stringify(about), along && JSON.stringify(along)]);
    for (const [i, f] of about.entries()) await tx.query('INSERT INTO page_files (id, message_id, bytes) VALUES ($1, $2, $3)', [f.id, made.id, files[i].bytes]);
    await tx.query('INSERT INTO page_inbox (message_id) VALUES ($1)', [made.id]);
    return { id: made.id };
  }),

  /** Stop: this very run, so that a press that comes late never stops the next one. The worker ends it and says so in the chat. One that is over needs nothing. */
  'POST /api/chat/stop': (user, { bot, run }, o) => o.db.transaction(async (tx) => {
    if (typeof run !== 'string') throw new Refused('bad_field');
    await owner(tx, user, o);
    await askStop(tx, { userId: user.id, botId: await botOf(tx, user, bot), run, surface: 'web' });
    return {};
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

  /** Edit on a card: the texts in it that can be changed. As in Slack and Discord (apps/gateway/src/forms/approval.js), saving them sends nothing. */
  'POST /api/chat/edit': (user, body, o) => o.db.transaction(async (tx) => {
    const { asks } = await toEdit(tx, user, body, o);
    return { fields: asks.fields.map(({ id, label, value }) => ({ id, label, value })) };
  }),

  /** values: by the id of the field. errors: what is wrong with which, and nothing was changed. changed: whether a new card comes. */
  'POST /api/chat/change': (user, { values, ...body }, o) => o.db.transaction(async (tx) => {
    if (!values || typeof values !== 'object') throw new Refused('bad_field');
    const { who, asks } = await toEdit(tx, user, body, o);
    const { errors, ...to } = changesOf(asks, values);
    if (errors) return { errors };
    if (to.changes.length && !await changeCall(tx, who, to)) throw new Refused('no_such_button');
    return { changed: to.changes.length > 0 };
  }),

  /** Don't ask again on a card: what the bot may do from then on without asking, and for how long. Nothing happens yet. */
  'POST /api/chat/always': (user, body, o) => o.db.transaction(async (tx) => (await opened(tx, user, body, o, 'always', openStanding)).asks),

  /** Yes to that, as it was shown (covers): the request that waits is allowed, and no more like it are asked about. made: 'made', or 'many' and nothing happened. */
  'POST /api/chat/stand': (user, { covers, days, ...body }, o) => o.db.transaction(async (tx) => {
    if (typeof covers !== 'string' || !HOW_LONG.some((d) => d.id === days)) throw new Refused('bad_field');
    const { who } = await opened(tx, user, body, o, 'always', openStanding);
    const made = await standFor(tx, who, { covers, forDays: days });
    if (!made) throw new Refused('no_such_button');
    return { made };
  }),
};
