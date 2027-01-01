// A look archie takes itself, for a bot that wakes on new mail, a review somebody asks for, or a meeting (packages/triggers/src/events.js).
// It is one fixed search in one tool, put together here from what the owner allowed: no bot has a say in it, and none sees the answer. What comes back
// is a few facts, never the text of a mail or of a pull request. As at the relay, what is asked is held to limits.js, and before each request
// it is looked up again whether this bot may still use that tool.
import { answerOf, foundIn, isObject, limitOf, line, mayCall } from './limits.js';
import { FROM_THE_START } from './ready.js';
import { readAnswer, withoutKey } from './relay/protocol.js';
import { post as defaultPost } from './relay/upstream.js';

const VERSION = '2025-03-26';
const TIMEOUT_MS = 15_000;
const PAGES = 4; // of mail, 50 conversations each, and of a calendar, 100 events each
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REVIEWS = 30;

/** Each kind of look, and the tool it is made in. */
export const LOOK_TOOLS = Object.freeze({
  mail: Object.freeze({ host: 'gmailmcp.googleapis.com', name: 'gmail', label: 'Gmail' }),
  review: Object.freeze({ host: 'api.githubcopilot.com', name: 'github', label: 'GitHub' }),
  meeting: Object.freeze({ host: 'calendarmcp.googleapis.com', name: 'google-calendar', label: 'Google Calendar' }),
});

/** why: closed (not now, and nobody's fault), gone (the tool was disconnected or taken from the bot), sign_in (its owner has to connect it again), failed. */
export class NoLook extends Error {
  constructor(why) { super(`no look: ${why}`); this.name = 'NoLook'; this.why = why; }
}
const failed = () => new NoLook('failed');
const list = (x) => { if (x === undefined) return []; if (!Array.isArray(x)) throw failed(); return x.filter(isObject); };
const idOf = (x, n = 300) => (typeof x === 'string' && x.length <= n && /^[\x21-\x7e]+$/.test(x) ? x : null);

// Upper and lower case and accents make no difference, as in Gmail's own search.
const fold = (x) => x.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const wordsOf = (x) => fold(x).match(/[\p{L}\p{N}]+/gu) ?? [];
const UNSPACED = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Thai}]/u; // written without spaces, or with more joined to a word
/** Are these very words in it, next to each other? */
const has = (text, part) => (UNSPACED.test(part) ? fold(text).includes(fold(part)) : ` ${wordsOf(text).join(' ')} `.includes(` ${wordsOf(part).join(' ')} `));

/** Is this one mail from them? from: a whole address, a domain, or words of a name. Who sent it can write any name, also one with an address in it, so the first two only go by the address. */
function isFrom(from, address, name) {
  const [want, at] = [from.toLowerCase(), address.toLowerCase()];
  if (want.includes('@')) return at === want;
  if (/^[\w-]+(\.[\w-]+)+$/.test(want)) return at.endsWith(`@${want}`) || at.endsWith(`.${want}`);
  const known = new Set(wordsOf(`${name} ${at.slice(0, at.lastIndexOf('@'))}`));
  return wordsOf(from).every((w) => known.has(w));
}

/** New mail in the inbox. A search finds whole conversations, so each mail is held against what the owner allowed by itself: in the inbox, from them, with
 * that word in its subject (whether it is in the text can't be told without reading that). newer_than keeps the search small; what counts as new is told by its id and its time. */
async function mail(call, { from, word, since }, now) {
  const query = ['in:inbox', 'newer_than:1d', ...(from ? [`from:(${from})`] : []), ...(word ? [`subject:("${word}")`] : [])].join(' ');
  const found = [];
  let pageToken;
  for (let i = 0; i < PAGES; i += 1) {
    const page = await call('search_threads', { query, pageSize: 50, view: 'THREAD_VIEW_MINIMAL', ...(pageToken ? { pageToken } : {}) });
    for (const m of list(page.threads).flatMap((t) => list(t.messages))) {
      const [id, at] = [idOf(m.id), Date.parse(m.date)];
      // sender is the address alone, and the names are beside it. In either form only what is last in <> is the address.
      const [, before, address] = (typeof m.sender === 'string' ? m.sender.slice(-1000) : '').match(/^(.*?)<?([^\s<>]+@[^\s<>@]+)>?\s*$/s) ?? [];
      const labels = new Set(m.labelIds?.map((l) => l.toUpperCase()));
      if (!id || !address || !labels.has('INBOX') || labels.has('SENT') || labels.has('DRAFT')) continue;
      const name = line(list(m.addressDisplayNames).find((n) => typeof n.emailAddress === 'string' && n.emailAddress.toLowerCase() === address.toLowerCase())?.displayName, 100) || line(before, 100);
      if ((from && !isFrom(from, address, name)) || (word && !has(typeof m.subject === 'string' ? m.subject : '', word))) continue;
      // Not one from before the last look, such as one put back in the inbox. An hour more, as mail can take a while to get there.
      if (!(at > Math.max(now - DAY, since ? since - 60 * MINUTE : 0))) continue;
      found.push({ id, at, facts: { from: name ? `${name} <${line(address, 100)}>` : line(address, 100), subject: line(m.subject, 200) || '(none)' } });
    }
    pageToken = typeof page.nextPageToken === 'string' && page.nextPageToken ? page.nextPageToken : null;
    if (!pageToken) break;
  }
  return { found: found.sort((a, b) => b.at - a.at).map(({ id, facts }) => ({ id, facts })), whole: false };
}

/** Open pull requests that wait for its owner's review. One that is asked for again later is new again, so what isn't there any more is forgotten: whole. */
async function review(call) {
  const page = await call('search_pull_requests', { query: 'is:pr is:open archived:false review-requested:@me', sort: 'updated', order: 'desc', perPage: REVIEWS });
  if (!Array.isArray(page.items)) throw failed();
  const items = list(page.items);
  return {
    found: items.flatMap((p) => {
      const url = idOf(p.html_url);
      if (!url || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url)) return [];
      return [{ id: url, facts: { title: line(p.title, 200) || '(none)', url, by: line(p.user?.login, 60) } }];
    }),
    whole: page.incomplete_results !== true && items.length < REVIEWS,
  };
}

/** What starts within the minutes before it that its owner chose, and until the next look. One that is moved is another one. */
async function meeting(call, { minutes, every }, now) {
  const until = now + minutes * MINUTE + every;
  const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
  const events = [];
  let pageToken;
  for (let i = 0; i < PAGES; i += 1) {
    const page = await call('list_events', { startTime: iso(now), endTime: iso(until), orderBy: 'startTime', pageSize: 100, ...(pageToken ? { pageToken } : {}) });
    events.push(...list(page.events));
    pageToken = typeof page.nextPageToken === 'string' && page.nextPageToken ? page.nextPageToken : null;
    if (!pageToken) break;
  }
  return {
    found: events.flatMap((e) => {
      const [id, starts, ends] = [idOf(e.id), Date.parse(e.start?.dateTime), Date.parse(e.end?.dateTime)]; // a whole day has only a date
      const people = list(e.attendees);
      if (!id || !(starts > now && starts <= until) || e.status === 'cancelled' || ![undefined, 'DEFAULT', 'FROM_GMAIL'].includes(e.eventType?.toUpperCase?.())
        || people.some((p) => p.self === true && p.responseStatus === 'declined')) return [];
      return [{ id: `${id} ${starts}`, facts: { title: line(e.summary, 200) || '(no title)', starts, ...(ends > starts ? { ends } : {}),
        people: people.filter((p) => p.self !== true && p.resource !== true).slice(0, 20).map((p) => line(p.displayName, 80) || line(p.email, 100)).filter(Boolean) } }];
    }),
    whole: false,
  };
}
const LOOKS = { mail, review, meeting };

/**
 * @param {object} o
 * @param {(userId: string) => Promise<boolean>} o.eligible  may they use archie, and tools?
 * @param {(row: object, options?: object) => Promise<string|null>} o.key  the tool's key, from the vault
 * @param {typeof defaultPost} [o.post]
 */
export function createLook({ db, eligible, key, post = defaultPost, clock = Date.now }) {
  /** The one tool this look is made in, as this bot has it now. access: what the owner allowed goes for this very turning on (access_gen) and this very sign-in
   * or key (conn_gen). It is another one once the tool was taken from the bot, or connected again: that can be with another account. Renewing a token by itself leaves it. */
  const TOOL = `SELECT c.id, c.host, c.url, c.auth, c.secret_ref, c.expires_at, c.status, c.taken_off_at, bc.access_gen || '.' || c.conn_gen AS access,
        bc.connection_id IS NOT NULL AND (bc.with_approval OR c.host = ANY($4::text[])) AS "on"
      FROM connections c JOIN users u ON u.id = c.user_id AND u.deleting_at IS NULL
        JOIN bots b ON b.id = $2 AND b.user_id = c.user_id AND b.deleted_at IS NULL
        LEFT JOIN bot_connections bc ON bc.bot_id = b.id AND bc.connection_id = c.id AND bc.user_id = c.user_id
      WHERE c.user_id = $1 AND c.host = $3 AND c.provider LIKE 'mcp:%' AND c.status <> 'revoked'`;
  const toolOf = async (userId, botId, what) => (await db.query(TOOL, [userId, botId, LOOK_TOOLS[what].host, FROM_THE_START])).rows[0] ?? null;

  return {
    /** For the card that asks: the tool as it is now, or what its owner has to do first. @returns {Promise<{ connection: string, access: string } | 'connect' | 'sign_in' | 'turn_on'>} */
    async ready(userId, botId, what) {
      const c = await eligible(userId) ? await toolOf(userId, botId, what) : null;
      if (!c || c.taken_off_at) return 'connect';
      if (c.status !== 'active') return 'sign_in';
      return c.on ? { connection: c.id, access: c.access } : 'turn_on';
    },

    /** Is what the owner allowed for a look still so? Asked before anything that was found with it goes on. */
    async stands(userId, botId, { what, connection, access }) {
      const now = await this.ready(userId, botId, what);
      return now.connection === connection && now.access === access;
    },

    /** The last look before something found with it is sent: the tool, the run's claim and whether its owner asked for it to stop, in one statement, so that none of them gets
     * old while another is waited for. @returns {Promise<{ stopping: boolean, stands: boolean }|null>} null: the run isn't this worker's any more. */
    async lastStands(userId, botId, { what, connection, access }, { runId, claimId }) {
      const may = await eligible(userId);
      const { rows: [c] } = await db.query(`SELECT r.stop_asked_at IS NOT NULL AS stopping, t.id, t.access, t."on", t.status, t.taken_off_at FROM runs r LEFT JOIN (${TOOL}) t ON true
        WHERE r.id = $5 AND r.claim_id = $6 AND r.status = 'running' AND r.lease_until > now()`, [userId, botId, LOOK_TOOLS[what].host, FROM_THE_START, runId, claimId]);
      return c ? { stopping: c.stopping, stands: may && c.id === connection && c.access === access && c.on && c.status === 'active' && !c.taken_off_at } : null;
    },

    /**
     * @param {{ userId: string, botId: string, spec: { what: 'mail'|'review'|'meeting', connection: string, access: string, from?: string, word?: string, minutes?: number }, since: number|null, every: number, admitted: () => Promise<boolean> }} o
     *   since: the last look that worked. every: ms until the next one. admitted: is it still wanted?
     * @returns {Promise<{ found: { id: string, facts: object }[], whole: boolean }>}  whole: that is all there is, so an id that isn't in it can be forgotten. Throws NoLook.
     */
    async look({ userId, botId, spec, since, every, admitted }) {
      const { host } = LOOK_TOOLS[spec.what];
      async function live() {
        if (!await admitted() || !await eligible(userId)) throw new NoLook('closed');
        const c = await toolOf(userId, botId, spec.what);
        if (!c || c.taken_off_at || c.id !== spec.connection || !c.on) throw new NoLook('gone');
        if (c.status !== 'active') throw new NoLook('sign_in');
        if (c.access !== spec.access) throw new NoLook('gone');
        return c;
      }
      let n = 0;
      let session = null;
      async function send(method, params, { notification = false } = {}) {
        const c = await live();
        if (new URL(c.url).search) throw failed();
        const k = c.auth === 'none' ? null : await key(c);
        if (c.auth !== 'none' && !k) throw new NoLook('sign_in');
        await live();
        const id = n += 1;
        const res = await post(c.url, { timeoutMs: TIMEOUT_MS, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...limitOf(host)?.headers,
          ...(k ? { authorization: `Bearer ${k}` } : {}), ...(session ? { 'mcp-session-id': session } : {}), ...(method !== 'initialize' ? { 'mcp-protocol-version': VERSION } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, params }) }).catch(() => { throw failed(); });
        await live();
        if (res.status === 401 || res.status === 403) throw new NoLook('sign_in');
        if (res.status < 200 || res.status >= 300) throw failed();
        if (notification) return null;
        for (const text of res.messages) {
          let answer;
          try { answer = readAnswer(withoutKey(JSON.parse(text), k), id); } catch { continue; }
          if (!answer) continue;
          if (answer.error) throw failed();
          return { result: answer.result, headers: res.headers };
        }
        throw failed();
      }
      async function call(name, args) {
        if (!mayCall(host, name, args)) throw failed();
        const result = answerOf(host, name, (await send('tools/call', { name, arguments: args })).result);
        const found = result?.isError ? null : foundIn(result);
        if (!found) throw failed();
        return found;
      }
      /** The tool needn't keep our session. Only while all is still as it was, and never with a new key. */
      async function close() {
        if (!session) return;
        try {
          const c = await live();
          const k = c.auth === 'none' ? null : await key(c, { refresh: false });
          if (c.auth !== 'none' && !k) return;
          await live();
          await post(c.url, { method: 'DELETE', timeoutMs: 5000, headers: { ...(k ? { authorization: `Bearer ${k}` } : {}), 'mcp-session-id': session, 'mcp-protocol-version': VERSION } });
        } catch { /* it may not support that, or be gone */ }
      }
      try {
        const { headers } = await send('initialize', { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'archie', version: '1' } });
        const sid = headers['mcp-session-id'];
        if (sid !== undefined && !(typeof sid === 'string' && /^[\x21-\x7e]{1,128}$/.test(sid))) throw failed();
        session = sid ?? null;
        await send('notifications/initialized', undefined, { notification: true });
        return await LOOKS[spec.what](call, { ...spec, since, every }, clock());
      } catch (err) {
        throw err instanceof NoLook ? err : failed(); // an answer in a form that isn't theirs, too: nothing of it is told
      } finally { await close(); }
    },
  };
}
