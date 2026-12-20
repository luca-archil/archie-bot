// The relay: archie sits between a bot's run and a person's outside tool. The bot never has the tool's key; it has a grant,
// and every message goes through here: who is asking (grants.js), whether it is allowed to be said (protocol.js), then a
// request of ours to the tool's recorded address with the key from the vault. The bot cannot choose the tool, the address, the
// session or any header: only the method and its parameters, from a short list.
import { post as defaultPost } from './upstream.js';
import { readAnswer, readRequest, Refused } from './protocol.js';

const VERSION = '2025-03-26';
const clip = (s, n) => String(s ?? '').slice(0, n);

/** In this first step nothing that changes anything goes through: a call waits for the approval step. */
export const refuseCalls = async () => ({ ok: false, message: "That needs the person's OK, which isn't set up yet." });

/**
 * @param {object} o
 * @param {{ check: Function }} o.grants
 * @param {(row: object) => Promise<string|null>} o.key  the tool's key, from the vault
 * @param {(url: string, o: object) => Promise<{ status: number, headers: object, messages: string[] }>} [o.post]
 * @param {(call: { userId: string, botId: string, runId: string, connection: object, tool: string, args: object, body: string }) => Promise<{ ok: boolean, message?: string }>} [o.approve]
 */
export function createRelay({ grants, key, post = defaultPost, approve = refuseCalls, log = () => {} }) {
  const sessions = new Map(); // grant -> Promise<{ id: string|null }>: our own session with the tool for this run; never the bot's
  let n = 0;

  async function send(row, message, session) {
    const k = row.auth === 'none' ? null : await key(row);
    if (row.auth !== 'none' && !k) throw new Refused(-32002, 'The tool needs the person to sign in again.');
    const upId = (n += 1);
    const body = JSON.stringify({ jsonrpc: '2.0', ...(message.notification ? {} : { id: upId }), method: message.method, params: message.params });
    const res = await post(row.url, { headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(k ? { authorization: `Bearer ${k}` } : {}), ...(session?.id ? { 'mcp-session-id': session.id } : {}), ...(session?.id || message.method !== 'initialize' ? { 'mcp-protocol-version': VERSION } : {}) }, body })
      .catch(() => { throw new Refused(-32003, 'The tool did not answer.'); });
    if (res.status === 401 || res.status === 403) throw new Refused(-32002, 'The tool needs the person to sign in again.');
    if (res.status === 404 && session?.id) throw Object.assign(new Refused(-32003, 'The tool ended the session.'), { again: true });
    if (res.status < 200 || res.status >= 300) throw new Refused(-32003, 'The tool failed.');
    if (message.notification) return { headers: res.headers };
    for (const text of res.messages) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { continue; }
      const answer = readAnswer(parsed, upId); // a request of the tool's to us, or someone else's answer, is dropped
      if (answer) return { answer, headers: res.headers };
    }
    throw new Refused(-32003, 'The tool answered in a way we do not use.');
  }

  function session(row) {
    let s = sessions.get(row.grantId);
    if (!s) {
      s = (async () => {
        const first = await send(row.connection, { method: 'initialize', params: { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'archie', version: '1' } } }, null);
        if (first.answer.error) throw new Refused(-32003, 'The tool failed.');
        const next = { id: typeof first.headers['mcp-session-id'] === 'string' ? first.headers['mcp-session-id'] : null };
        await send(row.connection, { method: 'notifications/initialized', notification: true }, next);
        return next;
      })();
      sessions.set(row.grantId, s);
      s.catch(() => sessions.delete(row.grantId));
    }
    return s;
  }

  async function forward(row, message) {
    for (let again = 0; ; again += 1) {
      const s = await session(row);
      try { return (await send(row.connection, message, s)).answer; } catch (err) {
        if (!err.again || again || message.method === 'tools/call') throw err; // a call is never sent twice by us
        sessions.delete(row.grantId); // ended on their side: one fresh start
      }
    }
  }

  const schema = (x) => (x && typeof x === 'object' && !Array.isArray(x) && JSON.stringify(x).length <= 16 * 1024 ? x : { type: 'object' }); // too big: no detail

  /** Only what the model needs from a tool list. The tool's own labels about itself ("read only", ...) are not passed on: nothing here trusts them. */
  function tools(result) {
    if (!Array.isArray(result.tools) || result.tools.length > 500) throw new Refused(-32003, 'The tool answered in a way we do not use.');
    const out = { tools: result.tools.filter((t) => t && typeof t.name === 'string' && t.name.length <= 128).map((t) => ({
      name: t.name, description: clip(t.description, 2000), inputSchema: schema(t.inputSchema) })) };
    if (typeof result.nextCursor === 'string' && result.nextCursor.length <= 512) out.nextCursor = result.nextCursor;
    return out;
  }

  /**
   * @param {{ token: string|undefined, body: string }} req
   * @returns {Promise<{ status: number, json?: object }>}
   */
  async function handle({ token, body }) {
    const row = await grants.check(token);
    if (!row) return { status: 401, json: { error: 'no' } };
    let id = null;
    try {
      const m = readRequest(body);
      id = m.id;
      const reply = (result) => ({ status: 200, json: { jsonrpc: '2.0', id, result } });
      if (m.method === 'notifications/initialized') return { status: 202 };
      if (m.method === 'ping') return reply({});
      if (m.method === 'initialize') {
        await session(row);
        return reply({ protocolVersion: VERSION, capabilities: { tools: {} }, serverInfo: { name: 'archie-relay', version: '1' } });
      }
      if (m.method === 'tools/list') {
        const keys = Object.keys(m.params);
        if (keys.some((k) => k !== 'cursor') || ('cursor' in m.params && (typeof m.params.cursor !== 'string' || m.params.cursor.length > 512))) throw new Refused(-32602, 'bad params', id);
        const a = await forward(row, { method: 'tools/list', params: m.params });
        return a.error ? { status: 200, json: { jsonrpc: '2.0', id, error: a.error } } : reply(tools(a.result));
      }
      // tools/call: the name and the arguments, and nothing else, go on, and only if the person said yes to exactly this.
      const { name, arguments: args = {} } = m.params;
      if (Object.keys(m.params).some((k) => !['name', 'arguments'].includes(k)) || typeof name !== 'string' || !name || name.length > 128
        || args === null || typeof args !== 'object' || Array.isArray(args)) throw new Refused(-32602, 'bad params', id);
      const ok = await approve({ userId: row.userId, botId: row.botId, runId: row.runId, connection: row.connection, tool: name, args, body });
      if (!ok.ok) {
        log('relay', { grant: row.grantId, call: 'declined' });
        return reply({ isError: true, content: [{ type: 'text', text: clip(ok.message, 300) }] });
      }
      // An approval can take minutes: the run and the tool must still be the ones it was for.
      if (!await grants.check(token)) return { status: 401, json: { error: 'no' } };
      const a = await forward(row, { method: 'tools/call', params: { name, arguments: args } });
      log('relay', { grant: row.grantId, call: a.error ? 'error' : 'done' });
      return a.error ? { status: 200, json: { jsonrpc: '2.0', id, error: a.error } } : reply(a.result);
    } catch (err) {
      if (!(err instanceof Refused)) { log('relay', { grant: row.grantId, call: 'failed', error: err?.name ?? 'error' }); return { status: 200, json: { jsonrpc: '2.0', id, error: { code: -32603, message: 'Something went wrong.' } } }; }
      return { status: err.code === -32700 || err.code === -32600 ? 400 : 200, json: { jsonrpc: '2.0', id: err.id ?? id, error: { code: err.code, message: err.message } } };
    }
  }

  return { handle, forget: (grantId) => sessions.delete(grantId) };
}
