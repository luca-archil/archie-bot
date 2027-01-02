// Approve before write. A bot's tool call waits here until its owner presses Allow on a card in their direct messages.
//  - The request (tool and arguments, as text) is stored once and never changes. The card is drawn from that text, a press
//    approves that row, and what is sent is that same text. Nothing is built again from the request. When the owner changes the text
//    (edit.js), that is another request with another card, and this one ends.
//  - A press counts only from the owner, on the card that was sent for it, while it is pending and before it expires. One
//    statement does that, and one statement consumes an approval, so each is used once, whatever the timing.
//  - A call its owner said not to ask about again (packages/db/src/standing-approvals.js) has no card. It gets a row here all the same, allowed by that rule, and
//    goes the rest of the way like any other.
//  - Nor has a call of a bot that works on its own (packages/db/src/works-alone.js), unless it sends something: then the card says that it goes by itself, and no answer means that it does.
//  - Anything that can't be shown whole and safely is not asked: the call is refused instead.
import { createHash } from 'node:crypto';
import { ALONE, CARD_OUT, copyDue, dmFits, DM_ORDER, firstDm, FOR_GOOD, IN_CHANNEL, mayStand, ruleStands, unsureSql } from '@archie/db';
import { editable } from './edit.js';
import { GOING, GOING_BY_CLOCK, listedSql, knowsMailSql, listParams, readsMailSql, RECIPIENT, unaskedOr } from './grants.js';

/** The same things the relay's own grant check needs, so a card is only sent while the approval could still be used. */
const LIVE = (a, { now, going } = { now: 'now()', going: GOING }) => `EXISTS (SELECT 1 FROM relay_grants g
    JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
    JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
    WHERE g.id = ${a}.grant_id AND g.run_id IS NOT DISTINCT FROM ${a}.run_id AND g.guest_id IS NOT DISTINCT FROM ${a}.guest_id AND g.revoked_at IS NULL AND g.expires_at > ${now} AND ${going})`;
/** Right before a card goes out: what came first in that transaction may have waited. */
const BY_CLOCK = { now: 'clock_timestamp()', going: GOING_BY_CLOCK };
/** Allowed on its card, or by a rule that still stands now: one that was stopped stops this call too. */
const ALLOWED = (a) => unaskedOr(a, `(${RECIPIENT(a)} OR ${ruleStands(a)})`);
/** Can what this asks about have words of its owner's mail? */
const mail = (a) => `(${readsMailSql({ userId: `${a}.user_id`, botId: `${a}.bot_id`, runId: `${a}.run_id` })} OR ${knowsMailSql({ userId: `${a}.user_id`, botId: `${a}.bot_id` })})`;
/** What a card is made of, and a direct message it can go to. */
const CARD_OF = `a.id, a.bot_id, ${mayStand('a')} AS stands, a.tool, a.args_json, CASE WHEN a.alone_id IS NULL THEN a.shown - 'sends' ELSE a.shown END AS connection, a.card_ref IS NOT NULL AS out, a.guest_id IS NOT NULL AS guest, (SELECT m.reply_to || jsonb_build_object('botId', m.bot_id, 'userId', m.user_id, 'gen', m.gen) FROM guest_messages m WHERE m.id = a.guest_id) AS place,
          (SELECT name FROM bots WHERE id = a.bot_id) AS bot, (EXTRACT(EPOCH FROM a.expires_at - now()) * 1000)::float8 AS left_ms`;
const DM = "jsonb_build_object('surface', d.surface, 'workspaceId', d.workspace_id, 'externalUserId', d.external_user_id, 'channelId', d.channel_id, 'app', d.app, 'verif', d.verif)";
/** A request its owner asked for themselves in a channel, which is out in a direct message of theirs and waits. Through a bot's own Slack app: only while that app is as it was and answers in channels. */
const NOTED = `FROM tool_approvals a JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL JOIN runs r ON r.id = a.run_id AND r.user_id = a.user_id AND r.trigger_kind = 'message'
    WHERE a.status = 'pending' AND a.card_ref IS NOT NULL AND a.guest_id IS NULL AND a.shown IS NOT NULL AND NOT ${mail('a')} AND ${IN_CHANNEL}`;
/** linkTo: see takeCard. */
async function cardOf(r, linkTo) {
  const where = r.place && await linkTo(r.place).catch(() => null);
  const known = !r.guest || (typeof where === 'string' && where.length <= LONGEST.length && LINK.test(where));
  const call = { tool: r.tool, args: JSON.parse(r.args_json), bot: r.bot, connection: r.connection, where, leftMs: r.left_ms, out: r.out };
  const text = known ? cardText(call) : null;
  return { id: r.id, botId: r.bot_id, text, look: text === null ? null : cardLook(call), buttons: cardButtons(r.id, call, r.stands) };
}
/** The card that who asked in a channel is shown alone there. Its buttons carry the key of the note. null: too long to be shown whole. */
function asideCard({ id, key, tool, args_json: args, bot, connection, left_ms: leftMs }) {
  const text = cardText({ tool, args: JSON.parse(args), bot, connection, where: null, leftMs, out: true });
  const [yes, no] = connection.sends ? ['Send now', 'Stop'] : ['Allow once', 'Decline'];
  return text === null ? null : { text, buttons: [{ action: `tool:in-ok:${id}:${key}`, label: yes, style: 'primary' }, { action: `tool:in-no:${id}:${key}`, label: no }] };
}
/**
 * The card has been out long enough (ms) and nobody pressed anything: it may go. By when the card was known to be out, and never without one. Nothing is written down for it: the request waits
 * on, so that Stop still counts, until the one statement that lets it go (dispatch; for a bot's own app, the last look: goes in grants.js). Only one of that and a press finds it waiting.
 */
const TIME_UP = (ms) => `(status = 'pending' AND alone_id IS NOT NULL AND card_ref IS NOT NULL AND shown ? 'sends' AND card_after - interval '1 minute' + ${Number(ms)} * interval '1 millisecond' <= now() AND expires_at > now())`;
/** When a request that is out on a card (a: its row) goes by itself, as in TIME_UP. Not at all if that is when it expires, or later: its card came too late. */
export const goesAt = (a) => `(${a}.card_after - interval '1 minute' + (${a}.shown->>'sends')::numeric * interval '1 millisecond')`;
export const WAIT_MS = 10 * 60_000;
export const GUEST_WAIT_MS = 4 * 60_000; // somebody waits in a channel, and the owner's other bots answer nobody else meanwhile
export const MAX_PENDING = 5;          // per person
export const MAX_PENDING_BOT = 3;      // per bot
export const MAX_STRING = 600;
const MAX_DEEP = 6;
const MAX_TEXT = 1200;
const MAX_CARD = 1800; // the whole card, with the buttons on the same message: within both Slack's and Discord's limit
const HIDDEN = /pass(word)?|secret|token|api[-_]?key|authorization|credential|cookie|private[-_]?key/i;

/** For the card's own words (names, hosts): nothing that would mention someone, break out of the line or hide in invisible characters. */
const plain = (s) => String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => (c === '\n' ? ' ' : '')).replace(/`/g, "'").replace(/</g, '‹').replace(/>/g, '›').replace(/@/g, '@​').replace(/&/g, '＆');
class Cant extends Error {}
/**
 * What the bot sent, quoted so that two different values never look the same: JSON quoting, and every character that could mention,
 * format, hide or reorder written as a \u escape. Something that can't be written that way is not shown, so the call is not asked.
 */
const quote = (s) => JSON.stringify(String(s)).replace(/[`<>@&\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu, (c) => {
  const n = c.codePointAt(0);
  if (n > 0xffff) throw new Cant();
  return `\\u${n.toString(16).padStart(4, '0')}`;
}).replaceAll('](', ']\\u0028'); // Discord's adapter would write that one differently

/**
 * What the owner sees: the arguments exactly, escaped. Null when they can't be shown whole: too long, too deep, too many.
 * @returns {string|null}
 */
export function show(args) {
  const all = walked(args);
  return all && textOf(all);
}
/** What kind of container, so that an empty object and an empty list never look alike or look like nothing. */
const kind = (x) => (Array.isArray(x) ? (x.length ? `list of ${x.length}:` : '[] (an empty list)') : Object.keys(x).length ? 'object:' : '{} (an empty object)');
const textOf = (all) => (all.length ? all.map(({ deep, key, at, value, inside }) => `${'  '.repeat(deep + 1)}${key === undefined ? `[${at}]` : `${quote(key)}:`} ${inside ?? scalar(value)}`).join('\n') : '  (no arguments)');
const scalar = (x) => (typeof x === 'string' ? quote(x) : String(x));
/** Every argument in its order, those inside another one under it: { deep, path, key or at (its place in a list), value or inside (what kind of container) }. Null as for show(). */
export function walked(args) {
  const all = [];
  const walk = (v, deep, path) => {
    if (v === null || typeof v !== 'object') return;
    if (deep > MAX_DEEP) throw new Cant();
    const keys = Object.keys(v);
    if (keys.length > 20) throw new Cant();
    for (const k of keys) {
      const list = Array.isArray(v);
      // Never approve blind: what looks private is not hidden from the owner, the call is not asked at all.
      if (!list && (k.length > 60 || HIDDEN.test(k))) throw new Cant();
      const x = v[k];
      const place = { deep, path: [...path, list ? Number(k) : k], ...(list ? { at: Number(k) } : { key: k }) };
      if (x !== null && typeof x === 'object') { all.push({ ...place, inside: kind(x) }); walk(x, deep + 1, place.path); continue; }
      if (typeof x === 'string' && x.length > MAX_STRING) throw new Cant();
      all.push({ ...place, value: x });
    }
  };
  try { walk(args, 0, []); return textOf(all).length <= MAX_TEXT ? all : null; } catch (err) { if (err instanceof Cant) return null; throw err; }
}
/**
 * For a card in parts, where every value has its own place: without the quotes, but only what can't be mistaken for anything else. A number or a yes
 * or no that is text keeps them (so a name like "1." is never taken for a place in a list), and so does what has an escape in it, begins with a sign or a space, ends with a space or reads like kind().
 * Here also what looks like a plain space, or like nothing, is written as an escape, and so is every accent or part of a letter in a text that another
 * one, spelled differently, would look the same as (not NFC).
 */
export const bare = (s) => {
  const escaped = (c) => { const n = c.codePointAt(0).toString(16); return n.length > 4 ? `\\u{${n}}` : `\\u${n.padStart(4, '0')}`; };
  const twin = s.normalize('NFC') !== s;
  const seen = quote(s).replace(/(?! )[\p{Zs}\p{Default_Ignorable_Code_Point}\u2800]/gu, escaped)
    .replace(/[^\0-\x7f]/gu, (c) => (twin && (/[\p{M}\u1100-\u11ff\ua960-\ua97f\ud7b0-\ud7ff]/u.test(c) || c.normalize('NFC') !== c) ? escaped(c) : c));
  return seen === `"${s}"` && /^[\p{L}\p{N}](?:.*\S)?$/u.test(s) && Number.isNaN(Number(s)) && !/^(?:true|false|null|(?:object|list of \d+):)$/.test(s) ? s : seen;
};

/** "in the next 4 minutes": until when a card can be answered. leftMs: for one that has less than the whole time, as after an edit. */
const inTime = (where, leftMs) => { const n = Math.ceil(Math.min(where ? GUEST_WAIT_MS : WAIT_MS, leftMs ?? Infinity) / 60_000); return n > 1 ? `in the next ${n} minutes` : 'in the next minute'; };

/** archie opens the page itself, at the address on the card: its own name for that look-up would tell nobody anything. */
const goesTo = ({ host, does }) => (does ? `${does.service}, through this bot's own app there` : host === 'pages.archie-look-up' ? 'the website at this address' : null);
/** out: this isn't the first card for it, so some of the minute is gone. */
const unless = (connection, where, leftMs, out) => (connection.sends ? `This goes by itself, once, ${out ? 'in less than a minute' : 'in about a minute'}, unless you press Stop.` : connection.host === 'pages.archie-look-up' ? `This is not opened unless you press Allow, ${inTime(where, leftMs)}. The bot may then open this same address again until it has finished answering.`
  : `This is not sent unless you press Allow, and then only once, ${inTime(where, leftMs)}.`);

/** @param {{ tool: string, args: object, bot?: string, connection: { name: string, host: string, about?: string }, where?: string|null, leftMs?: number }} o   where: for somebody else's question, the link to it. The arguments are in a code block, so nothing in them is formatted (quote writes every ` as an escape) */
export function cardText({ tool, args, bot, connection, where = null, leftMs, out = false }) {
  const body = show(args);
  if (body === null) return null;
  let name;
  try { name = quote(tool); } catch { return null; }
  const { does } = connection;
  const wants = connection.sends ? 'is about to' : 'wants to';
  const opening = does ? `${plain(bot ?? 'One of your bots')} ${wants} do this in ${does.service}, with its own app there.\n${doesText(does, true).join('\n')}\nExactly this will be sent:`
    : `${plain(bot ?? 'One of your bots')} ${wants} use \`${name}\` on ${plain(connection.name)} (${goesTo(connection) ?? plain(connection.url ?? connection.host)}). It will send:`;
  const text = `${where ? `Somebody else asked this bot something in a channel: ${where}\n` : ''}${opening}\n\`\`\`\n${body}\n\`\`\`\n${connection.about ? `${OPENS}: \`${plain(connection.about)}\`\n` : ''}${where ? 'If you press Allow, it can tell everybody in that channel what comes back. ' : ''}${unless(connection, where, leftMs, out)}`;
  return text.replaceAll('](', ']\\(').length <= MAX_CARD ? text : null; // as the chat service writes it
}
/** Said before the words of `about`: they are from a search, and more can have come since. */
const OPENS = 'This opens the whole conversation as it is now, also mail that came later. The search last showed';
/** What can't be put right is said first, and there is no "don't ask again" for it. */
const FINAL = "This can't be undone.";
/** Something in Discord or Slack (platform.js): in words first, with the names archie looked up. They are ready to show: actions/index.js describe(). steps: several on one card, each with its own words. */
const doesText = ({ says, notes, forGood, steps }, code) => (steps ? [`${steps.length} changes, in this order. The first that doesn't work is the last.`, ...steps.map((s, i) => { const [first, ...rest] = doesText(s, code); return `${i + 1}. ${first}${s.forGood ? `\n${rest.shift()}\n` : ' '}${rest.join(' ')}`.trimEnd(); }), ...notes]
  : [says, ...(forGood ? [code ? `**${FINAL}**` : FINAL] : []), ...notes]);
/** The same card in parts (CardLook in @archie/core), for a place that draws one itself. Only of what cardText() shows whole. */
export function cardLook({ tool, args, bot, connection, where = null, leftMs, out = false }) {
  const [who, asks] = [plain(bot ?? 'one of your bots'), (what) => (connection.sends ? `${plain(bot ?? 'One of your bots')} is about to ${what}` : `Can ${who} ${what}?`)];
  return {
    title: asks(`use ${bare(tool)} on ${plain(connection.name)}`),
    ...(connection.does && { title: asks(`do this in ${connection.does.service}`), before: doesText(connection.does).join(connection.does.steps ? '\n' : ' ') }),
    ...(where && { before: `Somebody else asked this bot something in a channel: ${where}` }),
    box: walked(args).map(({ deep, key, at, value, inside }) => ({ name: key === undefined ? `${at + 1}.` : bare(key), value: inside ?? (typeof value === 'string' ? bare(value) : String(value)), ...(deep && { deep }) })),
    after: [...(connection.about ? [`${OPENS}: ${connection.about}`] : []),
      `It goes to ${goesTo(connection) ?? connection.url ?? connection.host}`, // the address itself, to the letter (URL has written it, so it is plain ASCII): nothing here is formatted
       ...(where ? ['If you press Allow, it can tell everybody in that channel what comes back.'] : []),
      unless(connection, where, leftMs, out)],
  };
}
/** A link to where somebody else asked, as the chat service gives it: nothing else gets on the card. */
const LINK = /^https:\/\/[a-z0-9.-]+\/[\w./?=&-]*$/i;
export const LONGEST = `https://${'x'.repeat(192)}`; // the most room it may take, known before the link is
/** Is there a card for this call, whatever the bot is called (a name has 40 characters at most) and wherever somebody else asked? */
export const fitsCard = ({ tool, args, connection, guest }) => cardText({ tool, args, bot: 'x'.repeat(40), connection, where: guest ? LONGEST : null }) !== null;
/** Nothing to change or to remember on one that goes by itself. */
const goingButtons = (id) => [{ action: `tool:ok:${id}`, label: 'Send now', style: 'primary' }, { action: `tool:no:${id}`, label: 'Stop' }];
/** Allow comes first: by it the page knows which request a card is for (askedBy in packages/db). call: with it there is an Edit button, if something in them can be changed. stands: may a rule stand for it? */
export const cardButtons = (id, call, stands = false) => (call?.connection.sends ? goingButtons(id) : [{ action: `tool:ok:${id}`, label: 'Allow once', style: 'primary' }, ...(call && editable(call.connection.url, call.tool, call.args).length ? [{ action: `tool:edit:${id}`, label: 'Edit' }] : []), ...(stands ? [{ action: `tool:always:${id}`, label: 'Don\'t ask again' }] : []), { action: `tool:no:${id}`, label: 'Decline' }]);
export const hashOf = (tool, argsJson) => createHash('sha256').update(`${tool}\n${argsJson}`).digest('hex');

/** @param {{ db: { query: Function }, sleep?: (ms: number) => Promise<void>, pollMs?: number, waitMs?: number }} o */
export function createApprovals({ db, eligible = async () => true, lists = [], sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 500, waitMs = WAIT_MS, guestWaitMs = Math.min(waitMs, GUEST_WAIT_MS), countMs = ALONE.countMs }) {
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  return {
    /**
     * Put a call to the owner. Refused (with plain words) when it can't be shown whole, or too many are waiting.
     * about: what is behind an id in the arguments, in words (limits.js: finds). It goes on the card, and goes with the arguments once it is over.
     * does: what a call in Discord or Slack does, in words (platform.js). The same goes for it.
     * way: what the call may do by itself where the bot works on its own (works-alone.js): 'goes', 'counts', or null. The database decides whether it is such a bot.
     * guestId instead of runId: for a message from somebody else, which the card then says.
     * @returns {Promise<{ id: string }|{ refused: string }>}
     */
    async request({ userId, botId, runId = null, guestId = null, connectionId, grantId, tool, args, connection, about, does, way = null }) {
      const argsJson = JSON.stringify(args);
      // The endpoint as approved: where it goes, whole (no address that carries a password or a query, which can't be shown safely).
      let url;
      try { const u = new URL(connection?.url); url = u.username || u.password || u.search || u.hash || !/^https:$/.test(u.protocol) ? null : `${u.origin}${u.pathname}`; } catch { url = null; }
      if (!url) return { refused: 'That tool\'s address can\'t be shown in full, so the call was not asked. Nothing was sent.' };
      connection = { ...connection, url, ...(about && { about }), ...(does && { does }) };
      if (!fitsCard({ tool, args: JSON.parse(argsJson), connection, guest: Boolean(guestId) })) return { refused: "That call is too long, too complicated or too sensitive to show the person in full, so it was not asked. Nothing was sent." };
      const digest = hashOf(tool, argsJson);
      const shown = JSON.stringify({ name: String(connection?.name ?? '?'), host: String(connection?.host ?? '?'), url, ...(about && { about }), ...(does && { does }) });
      // Its owner said not to ask about this one: the database looks for the rule, and counts it.
      if (runId && !guestId) {
        const [ruled] = await rows('SELECT use_standing_approval($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id', [userId, botId, runId, connectionId, grantId, tool, argsJson, digest, shown]);
        if (ruled?.id) return { id: ruled.id };
      }
      const byItself = async () => (await rows('SELECT use_alone($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) AS id',
        [userId, botId, runId, connectionId, grantId, tool, argsJson, digest, shown, way === 'counts', waitMs, MAX_PENDING, MAX_PENDING_BOT]))[0]?.id;
      const gone = runId && !guestId && way === 'goes' && await byItself();
      if (gone) return { id: gone };
      // Never to a conversation that was not the person's own: only to a direct message they started with archie (owner_dms).
      if (!(await rows(`SELECT 1 FROM owner_dms d, (SELECT $2::uuid AS run_id) a WHERE d.user_id = $1 AND ${dmFits('a')} LIMIT 1`, [userId, runId])).length) return { refused: 'There is nowhere safe to ask the person yet. Ask them to send archie a direct message once (any message), then try again. Nothing was sent.' };
      const counted = runId && !guestId && way === 'counts' && await byItself();
      if (counted) return { id: counted };
      const [row] = await rows('SELECT ask_tool_approval($1, $2, $3, $4, $5, $6, $7, $9, $8, $10, $11, $12) AS id',
        [userId, botId, runId, connectionId, grantId, tool, argsJson, guestId ? guestWaitMs : waitMs, digest, shown, MAX_PENDING, MAX_PENDING_BOT]);
      return row?.id ? { id: row.id } : { refused: 'Too many calls are waiting for your answer already, or this run already has one waiting. Answer or decline it first.' };
    },

    /**
     * Until the owner answers, it expires, or `live()` says the run or tool is gone. When they change it, it goes on with the request that took its place: moved gets the id of that one.
     * @returns {Promise<'approved'|'due'|'declined'|'expired'|'cancelled'>} due: nobody pressed anything and its time is up. It can still be stopped
     */
    async wait(id, live = async () => true, moved = () => {}) {
      for (;;) {
        const [r] = await rows(`SELECT status, changed_to, expires_at < now() AS late, ${TIME_UP(countMs)} AS due FROM tool_approvals WHERE id = $1`, [id]);
        if (!r) return 'cancelled';
        if (r.changed_to) { id = r.changed_to; moved(id); continue; }
        if (r.status !== 'pending') return r.status;
        if (r.late) { await rows("UPDATE tool_approvals SET status = 'expired' WHERE id = $1 AND status = 'pending'", [id]); continue; }
        if (!await live()) { await rows("UPDATE tool_approvals SET status = 'cancelled' WHERE id = $1 AND status = 'pending'", [id]); continue; }
        if (r.due) return 'due';
        await sleep(pollMs);
      }
    },

    /** Use an approval, once. One that goes by itself is only read, due or with Send now pressed (in one look: it can be pressed right now): it is used when it goes (dispatch). @returns {Promise<{ tool: string, args: object }|null>} the stored text, parsed; null if it can't be used (again, or now) */
    async consume(id) {
      const counts = await rows(`SELECT tool, args_json, digest FROM tool_approvals WHERE id = $1 AND (${TIME_UP(countMs)} OR (status = 'approved' AND alone_id IS NOT NULL AND shown ? 'sends' AND expires_at > now())) AND ${RECIPIENT('tool_approvals')}`, [id]);
      const [r] = counts.length ? counts : await rows(`UPDATE tool_approvals SET status = 'consumed', consumed_at = now() WHERE id = $1 AND status = 'approved' AND expires_at > now() AND ${ALLOWED('tool_approvals')} RETURNING tool, args_json, digest`, [id]);
      // The stored text must still be what was approved.
      return r && hashOf(r.tool, r.args_json) === r.digest ? { tool: r.tool, args: JSON.parse(r.args_json) } : null;
    },

    /**
     * A press. Only the owner, only on the card that was sent for it, only while pending: otherwise nothing changes.
     * @returns {Promise<'approved'|'declined'|'over'|null>} null: not theirs, or not that card
     */
    async decide({ userId, id, yes, message, surface, workspaceId, actor }) {
      // The database decides (tool_approval_press, migration 0028): the gateway, which takes presses, can read and write no approval itself.
      const [r] = await rows('SELECT status, outcome, made FROM tool_approval_press($1, $2, $3, $4, $5, $6, $7, $8)',
        [userId, id, yes, String(surface ?? ''), String(workspaceId ?? ''), String(actor ?? ''), String(message?.channelId ?? ''), String(message?.messageId ?? '')]);
      if (r?.made) return r.status;
      return r ? endedKey(r) ?? 'over' : null;
    },

    /** The call was sent (or not). Until this is written an approval that was used counts as unknown. */
    // The text of the call is dropped with it: what stays is only what is needed to say what happened.
    // One that was due and never let go is used up by this too: nobody can send it any more.
    finish: (id, outcome) => rows(`UPDATE tool_approvals SET status = 'consumed', unasked = unasked OR status = 'pending', outcome = $2, args_json = '', shown = shown - 'about' - 'does'
      WHERE id = $1 AND (status = 'consumed' OR (status IN ('pending', 'approved') AND alone_id IS NOT NULL)) AND outcome IS NULL`, [id, outcome]),
    /** The last gate before the call is sent: the owner is not being deleted and is still on the lists, as of now. Still consumed, still in time, and only once. False: do not send.
     * What nobody pressed anything for is used here, if it still waits: stopped or ended before this, and it isn't sent; after this, and Stop is too late. */
    async dispatch(id) {
      const [owner] = await rows('SELECT a.user_id FROM tool_approvals a JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL WHERE a.id = $1', [id]);
      if (!owner || (!lists.length && !await eligible(owner.user_id))) return false;
      // This may wait, for somebody changing the lists for one. What it returns is worked out after that: still in time by the clock, and by a rule, with that rule and all the call needs still there (standing_goes).
      // False there leaves it marked, and the caller writes down that it was not sent.
      const [r] = await rows(`UPDATE tool_approvals SET dispatched_at = now(), status = 'consumed', unasked = unasked OR status = 'pending', decided_at = coalesce(decided_at, now()), consumed_at = coalesce(consumed_at, now())
      WHERE id = $1 AND (status = 'consumed' OR (status = 'approved' AND alone_id IS NOT NULL AND shown ? 'sends') OR ${TIME_UP(countMs)}) AND outcome IS NULL AND dispatched_at IS NULL AND expires_at > now()
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = tool_approvals.user_id AND u.deleting_at IS NULL) AND ${LIVE('tool_approvals')} AND ${ALLOWED('tool_approvals')}${listedSql('tool_approvals.user_id', 2, lists)} RETURNING CASE WHEN unasked THEN alone_goes(alone_id, grant_id, run_id, user_id, bot_id, connection_id, expires_at) WHEN rule_id IS NULL THEN expires_at > clock_timestamp()
        ELSE standing_goes(rule_id, grant_id, run_id, user_id, bot_id, connection_id, tool, created_at, expires_at) END AS goes`, [id, ...listParams(lists)]); // the identities are looked at in this same statement
      return r?.goes === true;
    },
    /** A restarted service has no one waiting: what was pending or approved but unused ends, and a call that was sent without a receipt is unknown. Presses after it fail closed. */
    /** How long this run has spent waiting for the person's answer on cards, ms: from the card's receipt to the moment the approval left pending, never past its deadline (run_waited_ms in the database, shared with the worker). */
    async waitedMs(runId) {
      const [r] = await rows('SELECT run_waited_ms($1) AS ms', [runId]);
      return Math.max(0, r?.ms ?? 0);
    },

    /** What this run sent without asking, by a rule or as its bot works on its own: a line each for under its answer. Empty when there was nothing. The second only where nobody else reads it. */
    async withoutAsking(runId) {
      const sent = await rows(`SELECT tool, shown->>'name' AS name, count(*)::int AS times, bool_or(outcome IS DISTINCT FROM 'sent') AS unsure FROM tool_approvals
        WHERE run_id = $1 AND rule_id IS NOT NULL AND dispatched_at IS NOT NULL AND outcome IS DISTINCT FROM 'not_sent' GROUP BY 1, 2 ORDER BY min(created_at)`, [runId]);
      const own = await rows(`SELECT CASE WHEN a.tool IN ('act', '${FOR_GOOD}') THEN '' ELSE a.tool END AS tool, a.shown->>'name' AS name, count(*)::int AS times, bool_or(a.outcome IS DISTINCT FROM 'sent') AS unsure FROM tool_approvals a JOIN runs r ON r.id = a.run_id
        WHERE a.run_id = $1 AND a.unasked AND a.dispatched_at IS NOT NULL AND a.outcome IS DISTINCT FROM 'not_sent'
          AND (r.reply_to->'private' = 'true'::jsonb OR (coalesce(r.reply_to->>'externalUserId', '') <> '' AND coalesce(r.reply_to->>'channelId', '') = '')) GROUP BY 1, 2 ORDER BY min(a.created_at)`, [runId]);
      const alone = own.map((s) => `${s.tool ? bare(s.tool) : 'something'} on ${plain(s.name)}${s.times > 1 ? `, ${s.times} times` : ''}${s.unsure ? ' (check that it went through)' : ''}`);
      const second = alone.length ? `Done without your Allow: ${alone.join('; ')}. This bot works on its own, and you can turn that off in its settings.` : '';
      if (!sent.length) return second;
      const each = sent.map((s) => `${bare(s.tool)} on ${plain(s.name)}${s.times > 1 ? `, ${s.times} times` : ''}${s.unsure ? ' (check that it went through)' : ''}`);
      return `Sent without asking you: ${each.join('; ')}. You can stop that in the bot's settings, under Without asking.${second && `\n${second}`}`;
    },

    async endAll() {
      await rows("UPDATE tool_approvals SET status = 'cancelled' WHERE status IN ('pending', 'approved')");
      // Used up but never marked as going out: it did not. Marked as going out and no answer: nobody knows.
      await rows("UPDATE tool_approvals SET outcome = CASE WHEN dispatched_at IS NULL THEN 'not_sent' ELSE 'unknown' END WHERE status = 'consumed' AND outcome IS NULL");
    },
    /** The configured app is not the one these DMs were with. They are forgotten and every card tied to them ends, in one statement, so nothing can bring one back. */
    forgetOtherApps: (surface, app) => rows(`WITH gone AS (DELETE FROM owner_dms WHERE surface = $1 AND app <> $2 RETURNING user_id, surface, workspace_id)
      UPDATE tool_approvals t SET status = 'cancelled' FROM gone WHERE t.user_id = gone.user_id AND t.card_surface = gone.surface AND t.card_workspace = gone.workspace_id AND t.status IN ('pending', 'approved')`, [surface, app]),
    async expire() { await rows("UPDATE tool_approvals SET status = 'expired' WHERE status IN ('pending', 'approved') AND expires_at < now()"); },
    async cancelRun(runId) { await rows("UPDATE tool_approvals SET status = 'cancelled' WHERE run_id = $1 AND status IN ('pending', 'approved')", [runId]); },
    async cancel(id) { await rows("UPDATE tool_approvals SET status = 'cancelled' WHERE id = $1 AND status IN ('pending', 'approved')", [id]); },

    /**
     * For the worker: the next card to send, with where and what.
     * @param {(place: object) => Promise<string|null>} [linkTo]   the link to somebody else's message. Without one there is no card (text: null), and it is tried
     *   again: the owner has to know who will read the answer
     */
    async takeCard(linkTo = async () => null) {
      const [r] = await rows(`UPDATE tool_approvals a SET card_after = now() + interval '1 minute', card_tries = card_tries + 1
        WHERE a.id = (SELECT p.id FROM tool_approvals p JOIN users u ON u.id = p.user_id AND u.deleting_at IS NULL
          WHERE p.status = 'pending' AND p.card_ref IS NULL AND p.card_after <= now() AND p.card_tries < 5 AND p.expires_at > now()
            AND ${LIVE('p')} AND p.shown IS NOT NULL
          ORDER BY p.created_at LIMIT 1 FOR UPDATE OF p SKIP LOCKED)
        RETURNING ${CARD_OF}, a.card_tries AS try, ${mail('a')} AS mail,
          (SELECT jsonb_agg(${DM} ORDER BY ${firstDm('a')})
             FROM owner_dms d WHERE d.user_id = a.user_id AND ${dmFits('a')}) AS "to"`);
      if (!r) return null;
      const to = r.to ?? [];
      // Where it didn't go out, another one of their direct messages is next. What may have words of their mail stays with the first.
      const from = r.mail || !to.length ? 0 : (r.try - 1) % to.length;
      return { ...await cardOf(r, linkTo), try: r.try, to: [...to.slice(from), ...to.slice(0, from)] };
    },
    /**
     * For the worker: the next one of the other cards. A request that is out is asked in every other direct message of its owner's too, until one is answered. Not when the
     * bot can have words of their mail: that stays in the one place it was asked in. to has that direct message alone.
     * @param {string[]|null} [quiet]   the services where a card can come without a sound: elsewhere it waits a few minutes for an answer first. null: nowhere
     */
    async takeCopy(linkTo = async () => null, quiet = null) {
      const [r] = await rows(`WITH next AS (SELECT p.id, p.user_id, d.surface, d.workspace_id, d.external_user_id, d.verif,
            jsonb_build_object('surface', d.surface, 'workspaceId', d.workspace_id, 'actor', d.external_user_id, 'channelId', d.channel_id) AS place FROM tool_approvals p
          JOIN users u ON u.id = p.user_id AND u.deleting_at IS NULL JOIN owner_dms d ON d.user_id = p.user_id
          LEFT JOIN tool_cards c ON c.approval_id = p.id AND c.surface = d.surface AND c.workspace_id = d.workspace_id
          WHERE p.status = 'pending' AND p.card_ref IS NOT NULL AND p.expires_at > now() AND NOT (d.surface = p.card_surface AND d.workspace_id = p.card_workspace)
            AND (c.approval_id IS NULL OR c.ref IS NULL AND c.after <= now() AND c.tries < 5) AND ${LIVE('p')} AND p.shown IS NOT NULL AND NOT ${mail('p')} AND ${copyDue('p', '$1')}
          ORDER BY p.created_at, ${DM_ORDER} LIMIT 1),
        taken AS (INSERT INTO tool_cards AS c (approval_id, user_id, surface, workspace_id, actor, dm, after, showing) SELECT id, user_id, surface, workspace_id, external_user_id, verif, now() + interval '1 minute',
            jsonb_build_array(place || '{"try": 1}') FROM next
          ON CONFLICT (approval_id, surface, workspace_id) DO UPDATE SET actor = excluded.actor, dm = excluded.dm, tries = c.tries + 1, after = excluded.after, 
            showing = c.showing || jsonb_build_array((excluded.showing->0) || jsonb_build_object('try', c.tries + 1))
            WHERE c.ref IS NULL AND c.after <= now() RETURNING *)
        SELECT ${CARD_OF}, taken.tries AS try, ${DM} AS "to" FROM taken JOIN tool_approvals a ON a.id = taken.approval_id
          JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = taken.surface AND d.workspace_id = taken.workspace_id AND d.verif = taken.dm`, [quiet]);
      return r ? { ...await cardOf(r, linkTo), try: r.try, to: [r.to], copy: true } : null;
    },
    /** As stillToSend, for one of those. */
    copyToSend: async ({ id, try: n }, to, tx = db) => (await tx.query(`SELECT 1 FROM tool_approvals a JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL
        JOIN tool_cards c ON c.approval_id = a.id AND c.surface = $3 AND c.workspace_id = $4 AND c.tries = $2 AND c.ref IS NULL
      WHERE a.id = $1 AND a.status = 'pending' AND a.expires_at > clock_timestamp() AND ${LIVE('a', BY_CLOCK)} AND NOT ${mail('a')}
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = $3 AND d.workspace_id = $4 AND d.external_user_id = $5 AND d.channel_id = $6 AND d.app = $7 AND d.verif = $8 AND d.verif = c.dm)`, [id, n, to.surface, String(to.workspaceId ?? ''), to.externalUserId, to.channelId, String(to.app ?? ''), to.verif])).rows.length > 0,
    /** It is out. Also when the request was answered or ended meanwhile: then toClose says on it how. False: nobody will, so whoever sent it has to end it. */
    copySent: async (id, n, { surface, workspaceId, actor, verif }, ref) => (await rows(`UPDATE tool_cards SET ref = $6,
        showing = (SELECT coalesce(jsonb_agg(CASE WHEN s->'try' = to_jsonb($2::int) THEN s || jsonb_build_object('messageId', $6::jsonb->>'messageId', 'ref', $6::jsonb) ELSE s END), '[]') FROM jsonb_array_elements(showing) s)
      WHERE approval_id = $1 AND surface = $3 AND workspace_id = $4 AND actor = $5 AND dm = $7 AND tries = $2 AND ref IS NULL RETURNING approval_id`,
    [id, n, surface, String(workspaceId ?? ''), String(actor ?? ''), JSON.stringify(ref), verif])).length > 0,
    /** Nothing shows of that try: it was never posted, or is off again. By its place, as the card that counts may have changed places since. Not when it is written down there after all: then toClose has it. */
    copyOff: (id, n, { surface, workspaceId }) => rows(`UPDATE tool_cards SET showing = (SELECT coalesce(jsonb_agg(s), '[]') FROM jsonb_array_elements(showing) s WHERE NOT (s @> $2::jsonb AND NOT s ? 'messageId'))
      WHERE approval_id = $1 AND showing @> jsonb_build_array($2::jsonb)`, [id, JSON.stringify({ try: n, surface, workspaceId: String(workspaceId ?? '') })]),
    /** Still pending, and this is the latest try? An older one that hung must not add a second card. tx: where the caller holds the list of people still. */
    stillToSend: async ({ id, try: n }, to, tx = db) => (await tx.query(`SELECT 1 FROM tool_approvals a JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL WHERE a.id = $1 AND a.card_tries = $2 AND a.card_ref IS NULL AND a.status = 'pending' AND a.expires_at > clock_timestamp() AND ${LIVE('a', BY_CLOCK)}
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = $3 AND d.workspace_id = $4 AND d.external_user_id = $5 AND d.channel_id = $6 AND d.app = $7 AND d.verif = $8)`, [id, n, to.surface, String(to.workspaceId ?? ''), to.externalUserId, to.channelId, String(to.app ?? ''), to.verif])).rows.length > 0,
    /** The card is out. Only if it still counts: it may already have been answered, or ended, while the chat service made us wait. */
    cardSent: async (id, n, { surface, workspaceId, actor, app, verif }, ref) => (await rows(`UPDATE tool_approvals SET card_surface = $3, card_workspace = $4, card_actor = $5, card_ref = $6, card_dm = $8, ${CARD_OUT} WHERE id = $1 AND card_tries = $2 AND card_ref IS NULL AND status = 'pending' AND expires_at > now()
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = tool_approvals.user_id AND d.surface = $3 AND d.workspace_id = $4 AND d.external_user_id = $5 AND d.channel_id = $6::jsonb->>'channelId' AND d.app = $7 AND d.verif = $8)
      AND ${LIVE('tool_approvals')} AND EXISTS (SELECT 1 FROM users u WHERE u.id = tool_approvals.user_id AND u.deleting_at IS NULL) RETURNING id`, [id, n, surface, String(workspaceId ?? ''), String(actor ?? ''), JSON.stringify(ref), String(app ?? ''), verif])).length > 0,

    /**
     * For the worker: the next request to put a note for in the channel its owner asked in (packages/db/src/tool-notes.js). Only once its card is out in a direct message, and never when
     * the bot can have words of their mail: then the channel gets nothing at all. services: those that can show somebody a card alone. Each is tried once: a second note would be one too many.
     */
    async takeNote(services) {
      const [r] = await rows(`INSERT INTO tool_notes (approval_id, user_id, place) SELECT a.id, a.user_id, r.reply_to ${NOTED} AND a.expires_at > now() AND ${LIVE('a')} AND r.reply_to->>'surface' = ANY ($1)
          AND NOT EXISTS (SELECT 1 FROM tool_notes n WHERE n.approval_id = a.id) ORDER BY a.created_at LIMIT 1
        ON CONFLICT (approval_id) DO NOTHING RETURNING approval_id AS id, place`, [services]);
      return r ? { ...r, buttons: [{ action: `tool:see:${r.id}`, label: 'Show me' }] } : null;
    },
    /**
     * The private card itself, for a service that shows it to who asked right away. unsure: it goes through an app whose buttons never reached us yet.
     * @returns {Promise<{ text: string, buttons: object[], unsure: boolean }|null>}   null: it is over, or can't be shown whole. It is in their direct messages
     */
    async noteCard(id) {
      const [r] = await rows(`SELECT ${CARD_OF}, n.key, ${unsureSql('a.bot_id')} AS unsure
        FROM tool_notes n JOIN tool_approvals a ON a.id = n.approval_id AND a.user_id = n.user_id WHERE a.id = $1 AND a.status = 'pending' AND a.expires_at > now()`, [id]);
      const card = r && asideCard(r);
      return card ? { ...card, unsure: r.unsure } : null;
    },
    /** As stillToSend, for a note. */
    noteToSend: async (id, tx = db) => (await tx.query(`SELECT 1 ${NOTED} AND a.id = $1 AND a.expires_at > clock_timestamp() AND ${LIVE('a', BY_CLOCK)} AND EXISTS (SELECT 1 FROM tool_notes n WHERE n.approval_id = a.id AND n.ref IS NULL)`, [id])).rows.length > 0,
    /** It is out. False: nobody will take it off, so whoever sent it has to. */
    noteSent: async (id, ref) => (await rows('UPDATE tool_notes SET ref = $2 WHERE approval_id = $1 AND ref IS NULL RETURNING 1', [id, JSON.stringify(ref)])).length > 0,
    /** Notes whose request doesn't wait any more, however it ended. The newest first, and for a day: one that can't be changed must not keep the others waiting. */
    notesToClose: () => rows(`SELECT n.approval_id AS id, n.place, n.ref FROM tool_notes n WHERE n.ref IS NOT NULL AND n.closed_at IS NULL AND n.created_at > now() - interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM tool_approvals a WHERE a.id = n.approval_id AND a.status = 'pending' AND a.expires_at > now()) ORDER BY n.created_at DESC LIMIT 20`),
    noteClosed: (id) => rows('UPDATE tool_notes SET closed_at = now() WHERE approval_id = $1', [id]),
    /**
     * For the gateway: the private card, for the one who asked there. who: their place in that service, the account it belongs to, and the app it came through when it is a bot's own (via, gen).
     * @returns {Promise<{ text: string, buttons?: object[] }|null>}   null: it is nothing of theirs
     */
    async openNote(id, { userId, surface, workspaceId, actor, via, gen }) {
      const [r] = await rows('SELECT * FROM tool_note_open($1, $2, $3, $4, $5, $6, $7)', [userId, id, surface, String(workspaceId ?? ''), String(actor), via ?? null, gen ?? null]);
      if (!r) return null;
      if (!r.key) return { text: closedText(r) };
      return asideCard({ ...r, id, connection: r.shown }) ?? { text: 'I can\'t show this one here. It is in your direct messages.' };
    },
    /** The answer on that card. @returns {Promise<string|null>} as decide() */
    async answerNote(id, yes, key, { userId, surface, workspaceId, actor, via, gen }) {
      const [r] = await rows('SELECT * FROM tool_note_press($1, $2, $3, $4, $5, $6, $7, $8, $9)', [userId, id, yes, surface, String(workspaceId ?? ''), String(actor), key, via ?? null, gen ?? null]);
      return r?.made ? r.status : r ? endedKey(r) ?? 'over' : null;
    },

    /** Cards whose request is over but still show buttons. at: of the other cards, the workspace it is in. places: the services there are now; another card in one that isn't there waits for it. Where the request is gone, with its tool say, each card that is known to show is over, the answered one too. Tried for a week. @returns {Promise<{ id: string, surface: string, at: string|null, ref: object, status: string }[]>} */
    async toClose(places = null) {
      const over = "(a.status IN ('expired', 'cancelled', 'declined') OR (a.status = 'consumed' AND a.outcome IS NOT NULL) OR (a.status = 'approved' AND a.expires_at < now())) AND a.created_at > now() - interval '7 days'";
      const how = `a.status, a.outcome, a.changed_to IS NOT NULL AS changed, ${HOW_ALONE} FROM tool_approvals a`;
      return rows(`(SELECT a.id, a.card_surface AS surface, NULL AS at, a.card_ref AS ref, ${how} WHERE a.card_ref IS NOT NULL AND a.card_closed_at IS NULL AND ${over}
          AND ($1::text[] IS NULL OR a.card_surface = ANY ($1) OR NOT EXISTS (SELECT 1 FROM tool_cards c WHERE c.approval_id = a.id AND c.showing @> jsonb_build_array(jsonb_build_object('surface', a.card_surface, 'workspaceId', a.card_workspace, 'messageId', a.card_ref->>'messageId')))) LIMIT 20)
        UNION ALL (SELECT c.approval_id, c.surface, c.workspace_id, c.ref, a.status, a.outcome, a.changed_to IS NOT NULL, ${HOW_ALONE} FROM tool_cards c JOIN tool_approvals a ON a.id = c.approval_id
          WHERE c.ref IS NOT NULL AND c.closed_at IS NULL AND c.created_at > now() - interval '7 days' AND ($1::text[] IS NULL OR c.surface = ANY ($1)) AND ${over} LIMIT 20)
        UNION ALL (SELECT c.approval_id, s->>'surface', s->>'workspaceId', s->'ref', 'gone', NULL, false, false, false FROM tool_cards c, jsonb_array_elements(c.showing) s
          WHERE s ? 'ref' AND c.created_at > now() - interval '7 days' AND ($1::text[] IS NULL OR s->>'surface' = ANY ($1)) AND NOT EXISTS (SELECT 1 FROM tool_approvals a WHERE a.id = c.approval_id) LIMIT 20)`, [places]);
    },
    /** It is off, or its message is gone. */
    closed: ({ id, surface, at, ref }) => {
      // By the message: a card that was answered is the request's own by then, and its place still stands with the others.
      const off = (place, message) => `showing = (SELECT coalesce(jsonb_agg(s), '[]') FROM jsonb_array_elements(c.showing) s WHERE NOT (s @> jsonb_build_object('surface', $2::text, 'workspaceId', ${place}, 'messageId', ${message})))`;
      return at === null ? rows(`WITH a AS (UPDATE tool_approvals SET card_closed_at = now() WHERE id = $1 AND card_surface = $2 RETURNING id, card_workspace, card_ref)
          UPDATE tool_cards c SET ${off('a.card_workspace', "a.card_ref->>'messageId'")} FROM a WHERE c.approval_id = a.id`, [id, surface])
        : rows(`UPDATE tool_cards c SET closed_at = CASE WHEN c.surface = $2 AND c.workspace_id = $3 AND c.ref->>'messageId' = $4 THEN now() ELSE c.closed_at END, ${off('$3::text', '$4::text')}
          WHERE c.approval_id = $1`, [id, surface, at, String(ref.messageId)]);
    },
    /** Old rows go. */
    async sweep() {
      // What was asked is not kept once it is over; the rest, who and what happened, goes after a week. The row of another card stays while that may still show: only it says so (the way back from 0085 looks there).
      await rows("UPDATE tool_approvals SET args_json = '', shown = shown - 'about' - 'does' WHERE args_json <> '' AND (status IN ('declined', 'expired', 'cancelled') OR (status = 'consumed' AND outcome IS NOT NULL))");
      await rows("DELETE FROM tool_approvals WHERE created_at < now() - interval '7 days'");
      await rows("DELETE FROM tool_cards c WHERE c.showing = '[]' AND NOT EXISTS (SELECT 1 FROM tool_approvals a WHERE a.id = c.approval_id)");
      await rows("DELETE FROM tool_notes WHERE created_at < now() - interval '7 days'");
      await rows('SELECT sweep_standing_approvals()');
    },
  };
}

/** What a card says when it is over. */
export const ENDED = {
  approved: "Allowed. It's being sent, once.",
  sent: 'Allowed. It was sent once.',
  failed: 'Allowed and sent once. The tool answered with an error.',
  unknown: "Allowed, but I can't tell whether it went through. Check before trying it again.",
  not_sent: 'Allowed, but it was not sent: the request had ended, run out of time or could not be made.',
  declined: 'Declined. Nothing was sent.',
  expired: 'It ran out of time. Nothing was sent.',
  cancelled: 'That request ended before you answered. Nothing was sent.',
  changed: 'You changed this request, so nothing was sent. The new one has its own card.',
  // Of a bot that works on its own: nobody pressed anything, or they pressed Stop.
  alone: "Nobody pressed Stop, so it's being sent, once.",
  alone_sent: 'Nobody pressed Stop, so it was sent, once.',
  alone_failed: 'Nobody pressed Stop, so it was sent, once. The answer was an error.',
  alone_unknown: "Nobody pressed Stop, so it went, but I can't tell whether it went through. Check before trying it again.",
  alone_not_sent: 'Nobody pressed Stop, but it was not sent: the request had ended, or this was turned off.',
  stopped: 'Stopped. Nothing was sent.',
  late: "Too late to stop it: it had been let through before you pressed. Check what was sent.",
  over: 'That request is over. Nothing was sent.',
  gone: 'That request is over.', // it is deleted, so nobody knows how it ended
};

/** The ENDED key for an answered approval, by what happened to it; null for anything else. */
const endedKey = ({ status, outcome }) => (status === 'consumed' ? outcome ?? 'approved' : ['approved', 'declined'].includes(status) ? status : null);
/** For closedText: a is tool_approvals. */
export const HOW_ALONE = "a.unasked, coalesce(a.shown ? 'sends', false) AS sends";
/** What a card says once it is over, by how it ended. */
export const closedText = ({ status, outcome, changed, unasked, sends }) => ENDED[unasked && ['approved', 'consumed'].includes(status) ? `alone${outcome ? `_${outcome}` : ''}` : sends && status === 'declined' ? 'stopped' : changed ? 'changed' : endedKey({ status, outcome }) ?? status] ?? ENDED.over;

/**
 * The relay's approve hook: ask, wait, then use the approval once and hand back the stored text to send. changed: it isn't what the bot asked for, the owner changed it.
 * @param {{ approvals: ReturnType<typeof createApprovals>, log?: Function }} o
 */
export function approveHook({ approvals, log = () => {} }) {
  const SAID = { declined: 'The person declined. Nothing was sent.', expired: 'The person did not answer in time. Nothing was sent.', cancelled: 'The request ended before it was answered. Nothing was sent.' };
  return async ({ userId, botId, runId, guestId, grantId, connection, tool, args, about, does, way, live }) => {
    const asked = await approvals.request({ userId, botId, runId, guestId, grantId, connectionId: connection.id, tool, args, connection, about, does, way });
    if (asked.refused) return { ok: false, message: asked.refused };
    let { id } = asked;
    const status = await approvals.wait(id, live, (next) => { id = next; });
    log('relay approval', { approval: id, status });
    if (status !== 'approved' && status !== 'due') return { ok: false, message: SAID[status] ?? SAID.cancelled };
    // Still the same run and tool? Checked before the approval is used up, so a call that does not go leaves no used approval.
    if (!await live()) { await (guestId ? approvals.cancel(id) : approvals.cancelRun(runId)); return { ok: false, message: SAID.cancelled }; }
    const used = await approvals.consume(id);
    if (!used && status === 'due') await approvals.cancel(id); // its card must not offer Stop for what isn't sent any more
    return used ? { ok: true, tool: used.tool, args: used.args, changed: id !== asked.id, approval: id, due: status === 'due', go: () => approvals.dispatch(id), done: (outcome) => approvals.finish(id, outcome) } : { ok: false, message: SAID.cancelled };
  };
}
