// The relay: archie sits between a bot's run and a person's outside tool. The bot never has the tool's key; it has a grant,
// and every message goes through here: who is asking (grants.js), whether it is allowed to be said (protocol.js), then a
// request of ours to the tool's recorded address with the key from the vault. The bot cannot choose the tool, the address, the
// session or any header: only the method and its parameters, from a short list.
import { answerOf, limitOf, mayCall } from '../limits.js';
import { post as defaultPost } from './upstream.js';
import { readAnswer, readRequest, Refused, withoutKey } from './protocol.js';
import { toolByItself } from './works-alone.js';

const VERSION = '2025-03-26';
/**
 * What the bot is told when the tool can't be used: which and where to fix it, but only if the owner alone reads the answer (grants.js: alone).
 * Otherwise neither the tool nor the reason, so that the bot has nothing to tell.
 */
const FIX = "the user can do that under Tools on archie's web page.";
const TROUBLE = {
  key: (c) => `${c.name} can't be used until the user ${c.auth === 'sign_in' ? 'signs in to it' : 'connects it'} again: ${FIX}`,
  refused: (c) => `${c.name} refused archie: it may not allow this, or the user has to ${c.auth === 'sign_in' ? 'sign in to it' : 'connect it'} again: ${FIX}`,
  silent: (c) => `${c.name} did not answer: it may be down for a while.`,
  failed: (c) => `${c.name} failed: that is a problem on its side, and it may pass.`,
  gone: (c) => `${c.name} isn't available in this archie any more.`,
  odd: (c) => `${c.name} answered in a way archie does not use.`,
  address: (c) => `${c.name} can't be used: its address has a ? in it, so archie can't ask for approval. The user connects it again without that: ${FIX}`,
};
const THEIR_WORD = 'This works only when your user asks for it in a message of their own, or in a schedule of theirs. Nothing was looked up.';
const OPENLY = "Something needed for this isn't working. Others may be able to read your reply: say only that, and that your owner can ask you in a direct message.";
const trouble = (row, what) => (row.alone ? new Refused(what === 'key' || what === 'refused' ? -32002 : -32003, TROUBLE[what](row.connection)) : new Refused(-32003, OPENLY));
const clip = (s, n) => String(s ?? '').slice(0, n);

/** In this first step nothing that changes anything goes through: a call waits for the approval step. */
export const refuseCalls = async () => ({ ok: false, message: "That needs the person's OK, which isn't set up yet." });

/**
 * @param {object} o
 * @param {{ check: Function }} o.grants
 * @param {(row: object) => Promise<string|null>} o.key  the tool's key, from the vault
 * @param {(url: string, o: object) => Promise<{ status: number, headers: object, messages: string[] }>} [o.post]
 * @param {(call: { userId: string, botId: string, runId: string|null, guestId: string|null, grantId: string, connection: object, tool: string, args: object, live: () => Promise<boolean> }) => Promise<{ ok: boolean, message?: string, tool?: string, args?: object }>} [o.approve]
 * @param {ReturnType<typeof import('../everyday.js').createEveryday>|null} [o.everyday]  the look-ups archie does itself: no server is contacted for those, and a card asks only before a bot that has the person's mail opens a page
 * @param {ReturnType<typeof import('./platform.js').createPlatform>|null} [o.platform]  Discord and Slack with the bot's own app
 * @param {boolean} [o.names]  may the owner's own runs be told which tool is in trouble? Not on an image where a later run in a channel can read what an earlier one was told.
 */
export function createRelay({ grants, key, post = defaultPost, approve = refuseCalls, names = true, everyday = null, platform = null, log = () => {} }) {
  const allowed = new Map(); // grant -> the addresses its owner allowed in this run: opening one again (its next part, its links) sends nothing new
  const sessions = new Map(); // grant -> Promise<{ id: string|null }>: our own session with the tool for this run; never the bot's
  const seen = new Map(); // grant -> Map(id -> words for a card): what this run's searches found, where only that can be opened (limits.js: finds). Kept nowhere else
  const MAX_SEEN = 500; // for one run
  const MAX_SESSIONS = 500; // the oldest is let go first; the next call of its run simply starts a new one
  let n = 0;

  /** Let the tool know a session is over, so it does not keep it: best effort, once, and never an error for anyone. */
  async function closeUpstream(entry) {
    if (!entry?.up?.id) return;
    try {
      // Our own session, closed with the person's credential only while that exact connection is still theirs and unchanged (grants.canClose),
      // and never with a refresh: after revocation, a replaced key, a removed bot or a deleted account nothing is sent at all.
      if (!await grants.canClose?.(entry)) return;
      const k = entry.connection.auth === 'none' ? null : await key(entry.connection, { refresh: false });
      if (entry.connection.auth !== 'none' && !k) return;
      if (!await grants.canClose?.(entry)) return; // asked again with the key in hand: deletion or a change may have begun meanwhile
      await post(entry.connection.url, { method: 'DELETE', timeoutMs: 5000, headers: { ...(k ? { authorization: `Bearer ${k}` } : {}), 'mcp-session-id': entry.up.id, 'mcp-protocol-version': VERSION } });
    } catch { /* the tool may not support it, or may be gone */ }
  }
  /** Forget a run's session and close ours at the tool. */
  function drop(grantId) {
    const entry = sessions.get(grantId);
    sessions.delete(grantId);
    seen.delete(grantId);
    if (entry?.p) entry.p.then((up) => closeUpstream({ ...entry, up }), () => {});
  }

  /** Still this run, this bot, this tool, this key? Asked before every request to the tool, and again once the key is in hand. */
  async function live(row) {
    const now = await grants.check(row.token);
    if (!now || now.grantId !== row.grantId) { drop(row.grantId); throw Object.assign(new Refused(-32001, 'ended'), { ended: true }); }
    const limit = limitOf(row.connection.host);
    if (limit?.alone && row.alone && now.alone !== true) { row.alone = false; throw new Refused(-32001, limit.openly); } // others read the answer by now
  }

  async function send(row, message, session) {
    await live(row);
    const c = row.connection;
    if (new URL(c.url).search) throw trouble(row, 'address'); // no card could show it: not contacted either, and its key isn't read
    const k = c.auth === 'none' ? null : await key(c);
    if (c.auth !== 'none' && !k) throw trouble(row, 'key');
    await live(row);
    // The last thing before the request leaves: whether it may still go (the client, the approval's deadline, once only). Nothing awaited after it.
    if (message.gate && !await message.gate()) throw new Refused(-32004, 'It was not sent: the request ended or ran out of time.');
    const upId = (n += 1);
    const body = JSON.stringify({ jsonrpc: '2.0', ...(message.notification ? {} : { id: upId }), method: message.method, params: message.params });
    const res = await post(c.url, { headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...limitOf(c.host)?.headers, ...(k ? { authorization: `Bearer ${k}` } : {}), ...(session?.id ? { 'mcp-session-id': session.id } : {}), ...(session?.id || message.method !== 'initialize' ? { 'mcp-protocol-version': VERSION } : {}) }, body })
      .catch(() => { throw trouble(row, 'silent'); });
    await live(row); // ended while we waited: nothing of the answer is used
    if (res.status === 401 || res.status === 403) throw trouble(row, 'refused');
    if (res.status === 404 && session?.id) throw Object.assign(trouble(row, 'failed'), { again: true });
    if (res.status < 200 || res.status >= 300) throw trouble(row, 'failed');
    if (message.notification) return { headers: res.headers };
    for (const text of res.messages) {
      let parsed;
      try { parsed = withoutKey(JSON.parse(text), k); } catch { continue; } // before anything is shortened, or a piece of the key could be left
      const answer = readAnswer(parsed, upId); // a request of the tool's to us, or someone else's answer, is dropped
      if (answer) return { answer, headers: res.headers };
    }
    throw trouble(row, 'odd');
  }

  function session(row) {
    let s = sessions.get(row.grantId)?.p;
    if (!s) {
      while (sessions.size >= MAX_SESSIONS) drop(sessions.keys().next().value);
      s = (async () => {
        const first = await send(row, { method: 'initialize', params: { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'archie', version: '1' } } }, null);
        if (first.answer.error) throw trouble(row, 'failed');
        const sid = first.headers['mcp-session-id'];
        if (sid !== undefined && !(typeof sid === 'string' && /^[\x21-\x7e]{1,128}$/.test(sid))) throw trouble(row, 'odd');
        const next = { id: sid ?? null };
        await send(row, { method: 'notifications/initialized', notification: true }, next);
        return next;
      })();
      sessions.set(row.grantId, { p: s, connection: row.connection, userId: row.userId, botId: row.botId, accessGen: row.accessGen });
      s.catch(() => sessions.delete(row.grantId));
    }
    return s;
  }

  async function forward(row, message) {
    for (let again = 0; ; again += 1) {
      const s = await session(row);
      try { return (await send(row, message, s)).answer; } catch (err) {
        if (!err.again || again || message.method === 'tools/call') throw err; // a call is never sent twice by us
        sessions.delete(row.grantId); // ended on their side: one fresh start (nothing to close)
      }
    }
  }

  const schema = (x) => (x && typeof x === 'object' && !Array.isArray(x) && JSON.stringify(x).length <= 16 * 1024 ? x : { type: 'object' }); // too big: no detail

  /** Only what the model needs from a tool list. The tool's own labels about itself ("read only", ...) are not passed on: nothing here trusts them. */
  function tools(row, result, limit) {
    if (!Array.isArray(result.tools) || result.tools.length > 500) throw trouble(row, 'odd');
    const out = { tools: result.tools.filter((t) => t && typeof t.name === 'string' && t.name.length <= 128 && (!limit || limit.calls.includes(t.name))).map((t) => ({
      name: t.name, description: clip(t.description, 2000), inputSchema: schema(t.inputSchema) })) };
    return out;
  }

  /**
   * @param {{ token: string|undefined, body: string }} req
   * @returns {Promise<{ status: number, json?: object }>}
   */
  async function handle({ token, body, gone }) {
    const row = await grants.check(token);
    if (!row) return { status: 401, json: { error: 'no' } };
    row.token = token;
    row.alone = names && row.alone === true;
    let id = null;
    try {
      const m = readRequest(body);
      id = m.id;
      const reply = (result) => ({ status: 200, json: { jsonrpc: '2.0', id, result } });
      if (m.method === 'notifications/initialized') return { status: 202 };
      if (m.method === 'ping') return reply({});
      const own = everyday?.of(row.connection);
      if (own && !(own.acts ? platform : everyday.on(own))) throw trouble(row, 'gone');
      if (m.method === 'initialize') {
        if (!own) await session(row);
        return reply({ protocolVersion: VERSION, capabilities: { tools: {} }, serverInfo: { name: 'archie-relay', version: '1' } });
      }
      if (m.method === 'tools/list') {
        // First page only: a cursor from the bot would be an argument we did not choose, sent under the person's key.
        if (Object.keys(m.params).length) throw new Refused(-32602, 'bad params', id);
        if (own?.near && !row.alone) return reply({ tools: [] }); // as below
        if (own) return reply({ tools: own.acts ? platform.tools(own.acts) : everyday.tools(own) });
        if (limitOf(row.connection.host)?.alone && !row.alone) return reply({ tools: [] }); // none of them could be used here
        const a = await forward(row, { method: 'tools/list', params: {} });
        return a.error ? { status: 200, json: { jsonrpc: '2.0', id, error: { code: -32003, message: trouble(row, 'failed').message } } } : reply(tools(row, a.result, limitOf(row.connection.host)));
      }
      // tools/call: the name and the arguments, and nothing else, go on, and only if the person said yes to exactly this.
      const { name } = m.params;
      let { arguments: args = {} } = m.params;
      if (Object.keys(m.params).some((k) => !['name', 'arguments'].includes(k)) || typeof name !== 'string' || !name || name.length > 128
        || args === null || typeof args !== 'object' || Array.isArray(args)) throw new Refused(-32602, 'bad params', id);
      if (own?.acts) {
        const live = async () => { const now = gone?.() ? null : await grants.check(token); if (!now) throw Object.assign(new Refused(-32001, 'ended'), { ended: true }); return { alone: names && now.alone === true, to: now.to }; };
        const said = await platform.call({ service: own.acts, userId: row.userId, botId: row.botId, name, args, alone: row.alone, to: row.to, grantId: row.grantId, live, ownWord: () => grants.ownWord(row),
          last: async (o) => { const at = await grants.goes({ token, userId: row.userId, service: own.acts, ...o }); return !at || gone?.() ? null : at.busy ? { busy: true } : { alone: names && at.alone, to: at.to, silent: at.silent, known: at.known }; },
          ask: (call) => approve({ userId: row.userId, botId: row.botId, runId: row.runId, guestId: row.guestId, grantId: row.grantId, connection: row.connection, ...call,
            live: async () => !gone?.() && Boolean(await grants.check(token)) }) });
        if (!said.busy) await live();
        log('relay', { grant: row.grantId, call: said.wrong ? 'error' : 'done' });
        return reply({ ...(said.wrong && { isError: true }), content: [{ type: 'text', text: said.text }] });
      }
      if (own) {
        args = everyday.exact({ tool: own, args }); // the card, the request and what is allowed from then on are all this address
        // Where somebody is: for them alone, and never because of what a mail, a page or another person says.
        if (own.near && !(row.alone && await grants.ownWord(row))) {
          log('relay', { grant: row.grantId, call: 'not_allowed' });
          return reply({ isError: true, content: [{ type: 'text', text: row.alone ? THEIR_WORD : OPENLY }] });
        }
        // Reading from a public service, without a key: turning it on was the owner's yes. Still this run and tool before each request, and after the last.
        const live = async () => {
          const now = gone?.() ? null : await grants.check(token);
          if (!now) throw Object.assign(new Refused(-32001, 'ended'), { ended: true });
          if (own.near && now.alone !== true) { row.alone = false; throw new Refused(-32001, OPENLY); } // others read the answer by now
        };
        // The same and where they are, in one look: nothing can change between the two, and nothing else is waited for before it goes.
        const spot = async () => {
          const now = gone?.() ? null : await grants.near(token);
          if (!now || gone?.()) throw Object.assign(new Refused(-32001, 'ended'), { ended: true });
          if (now.busy) throw new Error('busy');
          if (!now.alone) { row.alone = false; throw new Refused(-32001, OPENLY); }
          return { at: now.spot, mail: now.mail, age: now.age };
        };
        // An address can carry words out, and mail can carry somebody's orders: a bot that has the person's mail opens only what they allowed, and a redirect is one more address.
        const asks = Boolean(own.asksWithMail) && !everyday.problem({ tool: own, name, args }) && await grants.readsMail(row);
        let ok = null;
        if (asks && !allowed.get(row.grantId)?.has(args.address)) {
          ok = await approve({ userId: row.userId, botId: row.botId, runId: row.runId, guestId: row.guestId, grantId: row.grantId, connection: row.connection, tool: name, args,
            live: async () => !gone?.() && Boolean(await grants.check(token)) });
          if (!ok.ok && !await grants.check(token)) return { status: 401, json: { error: 'no' } };
          if (!ok.ok) return reply({ isError: true, content: [{ type: 'text', text: clip(ok.message ?? 'Nothing was sent.', 300) }] });
        }
        let left = false; // as below: only from here on can the site have got anything
        const leaving = async () => {
          if (ok?.go && !await ok.go()) throw Object.assign(new Refused(-32001, 'ended'), { ended: true });
        };
        // Not in leaving: its answer can come after the time for the page was up, and then nothing was sent.
        const sending = () => {
          left = true;
          if (ok) {
            if (allowed.size >= MAX_SESSIONS && !allowed.has(row.grantId)) allowed.delete(allowed.keys().next().value);
            allowed.set(row.grantId, (allowed.get(row.grantId) ?? new Set()).add(args.address));
          }
        };
        let said;
        try {
          said = await everyday.call({ tool: own, name, args: ok?.args ?? args, userId: row.userId, live, ...(own.near && { spot }), ...(asks && { leaving, sending, onward: () => false }) });
        } finally { await ok?.done?.(!left ? 'not_sent' : said && !said.lost ? 'sent' : 'unknown').catch(() => {}); }
        await live();
        log('relay', { grant: row.grantId, call: said ? 'looked_up' : 'error' });
        return reply({ ...(said && !said.wrong ? {} : { isError: true }), content: [{ type: 'text', text: said?.text ?? (row.alone ? TROUBLE.silent(row.connection) : OPENLY) }] });
      }
      const limit = limitOf(row.connection.host);
      const notAllowed = () => {
        log('relay', { grant: row.grantId, call: 'not_allowed' });
        return reply({ isError: true, content: [{ type: 'text', text: row.alone ? limit.no : limit.openly }] });
      };
      if (limit?.alone && !row.alone) return notAllowed();
      if (!mayCall(row.connection.host, name, args)) return notAllowed(); // before the person is asked: their yes couldn't allow it either
      const opens = limit?.finds?.opens === name;
      const about = opens ? seen.get(row.grantId)?.get(limit.finds.id(args)) : undefined;
      if (opens && !about) { log('relay', { grant: row.grantId, call: 'not_found' }); return reply({ isError: true, content: [{ type: 'text', text: limit.finds.no }] }); }
      const ok = await approve({ userId: row.userId, botId: row.botId, runId: row.runId, guestId: row.guestId, grantId: row.grantId, connection: row.connection, tool: name, args, way: toolByItself(row.connection, name, args, row.alone), ...(about && { about }),
        live: async () => !(gone?.() ?? false) && Boolean(await grants.check(token)) });
      if (!ok.ok || typeof ok.tool !== 'string' || !ok.args) {
        if (!await grants.check(token)) return { status: 401, json: { error: 'no' } };
        log('relay', { grant: row.grantId, call: 'declined' });
        return reply({ isError: true, content: [{ type: 'text', text: clip(ok.message ?? 'Nothing was sent.', 300) }] });
      }
      // An approval can take minutes: the run and the tool must still be the ones it was for.
      const now = await grants.check(token);
      if (!now) { await ok.done?.('not_sent').catch(() => {}); return { status: 401, json: { error: 'no' } }; }
      if (limit?.alone && now.alone !== true) { row.alone = false; await ok.done?.('not_sent').catch(() => {}); return notAllowed(); }
      // What is sent is the approved copy, as it was stored: never the request again. The owner may have changed it, so it is held to the same limits.
      if (!mayCall(row.connection.host, ok.tool, ok.args)) { await ok.done?.('not_sent').catch(() => {}); return notAllowed(); }
      // If it throws, the tool may have taken the call: that is recorded as unknown, and it is never sent again.
      // Whether the request could have left is known only at the last step (the gate): before it, nothing was sent; after it, an error means we can't tell.
      let gated = false;
      const gate = async () => {
        if (gone?.()) return false;
        if (ok.go && !await ok.go()) return false;
        if (gone?.()) return false; // left while the decision was awaited: nothing is sent
        gated = true;
        return true;
      };
      let a;
      try { a = await forward(row, { method: 'tools/call', params: { name: ok.tool, arguments: ok.args }, gate }); } catch (e) {
        await ok.done?.(gated ? 'unknown' : 'not_sent').catch(() => {});
        if (e.ended) throw e;
        log('relay', { grant: row.grantId, call: gated ? 'unknown' : 'not_sent' });
        const text = gated ? `${row.alone && e instanceof Refused ? e.message : 'No answer came back.'} It is not known whether the tool took the call. Do not send it again unless the person asks.`
          : `${e instanceof Refused ? e.message : 'Something went wrong.'} Nothing was sent.`;
        return reply({ isError: true, content: [{ type: 'text', text: clip(text, 500) }] });
      }
      if (!a.error) a.result = answerOf(row.connection.host, ok.tool, a.result);
      await ok.done?.(a.error ? 'failed' : 'sent').catch(() => {});
      log('relay', { grant: row.grantId, call: a.error ? 'error' : 'done' });
      if (limit?.finds?.search === ok.tool && !a.error && !a.result.isError) {
        const all = seen.get(row.grantId) ?? new Map();
        for (const [found, words] of limit.finds.of(a.result)) if (all.has(found) || all.size < MAX_SEEN) all.set(found, words);
        seen.set(row.grantId, all);
      }
      // What the tool says went wrong can name it, and why: only for the owner alone. What it found is passed on either way.
      if (!row.alone && a.error) return { status: 200, json: { jsonrpc: '2.0', id, error: { code: -32003, message: OPENLY } } };
      if (!row.alone && a.result.isError) return reply({ isError: true, content: [{ type: 'text', text: OPENLY }] });
      if (a.error) return { status: 200, json: { jsonrpc: '2.0', id, error: a.error } };
      if (!ok.changed) return reply(a.result);
      // The bot would otherwise go on telling what it had asked for. What others read is not told what the owner took out or put in.
      const text = `Your user changed the text of this request before allowing it, and only that was sent${row.alone ? `: ${JSON.stringify(ok.args)}` : '. Don\'t say here what your own request said'}. This is the answer to it.`;
      const { structuredContent, content, ...rest } = a.result; // a client that is given both may show the bot only the first, without our words
      const said = Array.isArray(content) && content.length ? content : structuredContent === undefined ? [] : [{ type: 'text', text: JSON.stringify(structuredContent) }];
      return reply({ ...rest, content: [{ type: 'text', text }, ...said] });
    } catch (err) {
      if (err.ended) return { status: 401, json: { error: 'no' } };
      if (!(err instanceof Refused)) { log('relay', { grant: row.grantId, call: 'failed', error: err?.name ?? 'error' }); return { status: 200, json: { jsonrpc: '2.0', id, error: { code: -32603, message: 'Something went wrong.' } } }; }
      return { status: err.code === -32700 || err.code === -32600 ? 400 : 200, json: { jsonrpc: '2.0', id: err.id ?? id, error: { code: err.code, message: err.message } } };
    }
  }

  /** Before any body is read: is this a live grant at all? */
  const admit = async (token) => Boolean(await grants.check(token));

  /** Sessions of grants that no longer pass are closed: a run that ended, a lease that lapsed, access taken away. */
  async function sweep() {
    const dead = new Set([...sessions.keys(), ...seen.keys()]);
    for (const id of await grants.liveIds([...dead])) dead.delete(id);
    for (const id of dead) drop(id);
    return dead.size;
  }
  const timer = setInterval(() => { sweep().catch(() => {}); }, 30_000);
  timer.unref?.();

  return { handle, admit, sweep, size: () => sessions.size, forget: drop, stop: () => clearInterval(timer) };
}
