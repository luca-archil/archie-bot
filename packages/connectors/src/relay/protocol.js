// What a bot may say to a tool through the relay. One JSON-RPC message per request, from a short list of methods.
// Anything else is refused here, before it can reach the tool: batches, notifications we don't know, ambiguous JSON.

/** A decimal as digits and a power of ten, so "1e21", "1000e18" and String(1e21) compare equal. Zero is "0". */
function canon(text) {
  const m = /^(-?)(\d*)\.?(\d*)(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m) return null;
  let digits = m[2] + m[3];
  let exp = Number(m[4] ?? 0) - m[3].length;
  const lead = /^0*/.exec(digits)[0].length;
  digits = digits.slice(lead);
  const trail = /0*$/.exec(digits)[0].length;
  digits = digits.slice(0, digits.length - trail);
  exp += trail;
  return digits === '' ? '0' : `${m[1]}${digits}e${exp}`;
}
/** Does the double hold exactly the number that was written? (More digits than it keeps, overflow, underflow, a subnormal and negative zero all say no.) */
export function exact(literal, n) {
  if (!Number.isFinite(n) || Object.is(n, -0)) return false;
  const a = canon(literal);
  return a !== null && a === canon(String(n));
}

export class Refused extends Error {
  constructor(code, message, id = null) { super(message); this.name = 'Refused'; this.code = code; this.id = id; }
}

const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 24;

/**
 * JSON that means one thing: no repeated names in an object, no __proto__, no deep nesting, no trailing text.
 * (JSON.parse takes the last of two equal names; the tool might take the first.)
 */
export function strictJson(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw new Refused(-32600, 'too large');
  let i = 0;
  const bad = () => { throw new Refused(-32700, 'not clear JSON'); };
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i += 1; };
  function value(depth) {
    if (depth > MAX_DEPTH) bad();
    ws();
    const c = text[i];
    if (c === '{') {
      i += 1;
      const o = Object.create(null);
      ws();
      if (text[i] === '}') { i += 1; return o; }
      for (;;) {
        ws();
        if (text[i] !== '"') bad();
        const k = string();
        if (k === '__proto__' || k in o) bad();
        ws();
        if (text[i] !== ':') bad();
        i += 1;
        o[k] = value(depth + 1);
        ws();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === '}') { i += 1; return o; }
        bad();
      }
    }
    if (c === '[') {
      i += 1;
      const a = [];
      ws();
      if (text[i] === ']') { i += 1; return a; }
      for (;;) {
        a.push(value(depth + 1));
        ws();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === ']') { i += 1; return a; }
        bad();
      }
    }
    if (c === '"') return string();
    const m = /^(-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 64));
    if (!m) bad();
    i += m[0].length;
    const n = JSON.parse(m[0]);
    // A number that would lose digits or overflow is not what was written: refused, so what is shown is what is sent.
    if (typeof n === 'number' && !exact(m[0], n)) bad(); // not the number as written: refused, so what is shown, stored and sent is the same
    return n;
  }
  function string() {
    const start = i;
    i += 1;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (text[i] !== '"') bad();
    i += 1;
    try { return JSON.parse(text.slice(start, i)); } catch { return bad(); }
  }
  const v = value(0);
  ws();
  if (i !== text.length) bad();
  return v;
}

/** Methods a bot may use. tools/call is the only one that can change anything, and it goes through the approval. */
export const METHODS = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call']);

/** @returns {{ id: string|number|null, method: string, params: object }}  id null: a notification. Throws Refused. */
export function readRequest(text) {
  const m = strictJson(text);
  if (Array.isArray(m)) throw new Refused(-32600, 'one message at a time');
  if (!m || typeof m !== 'object') throw new Refused(-32600, 'not a request');
  const keys = Object.keys(m);
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string' || keys.some((k) => !['jsonrpc', 'id', 'method', 'params'].includes(k))) throw new Refused(-32600, 'not a request');
  const hasId = 'id' in m;
  if (hasId && !(typeof m.id === 'string' && m.id.length <= 128) && !Number.isSafeInteger(m.id)) throw new Refused(-32600, 'bad id');
  const id = hasId ? m.id : null;
  if (!METHODS.has(m.method)) throw new Refused(-32601, 'not available here', id);
  const isNote = m.method.startsWith('notifications/');
  if (isNote === hasId) throw new Refused(-32600, isNote ? 'a notification has no id' : 'a request needs an id', id);
  if ('params' in m && (m.params === null || typeof m.params !== 'object' || Array.isArray(m.params))) throw new Refused(-32602, 'bad params', id);
  const params = m.params ?? Object.create(null);
  // Every MCP client adds a progress token of its own here. It is not an argument: left out, so it is never sent to a tool, and what a card shows is all there is.
  if ('_meta' in params) {
    if (params._meta === null || typeof params._meta !== 'object' || Array.isArray(params._meta)) throw new Refused(-32602, 'bad params', id);
    delete params._meta;
  }
  return { id, method: m.method, params };
}

/**
 * What a tool sent, with the key it was sent taken out wherever it repeats it: the bot must not see it, and nothing after us knows
 * it to look for it. Only the key as it is; a tool that encodes it first is not caught.
 */
export function withoutKey(value, key) {
  if (!key) return value;
  if (typeof value === 'string') return value.replaceAll(key, '[key]');
  if (Array.isArray(value)) return value.map((v) => withoutKey(v, key));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.replaceAll(key, '[key]'), withoutKey(v, key)]));
}

/** What a tool answered, if it is the answer to the request: a result or an error for this id, nothing that asks us anything. */
export function readAnswer(message, id) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || 'method' in message || message.id !== id) return null;
  if ('result' in message === 'error' in message) return null;
  if ('error' in message) {
    const e = message.error;
    if (!e || typeof e.code !== 'number') return null;
    return { jsonrpc: '2.0', id, error: { code: e.code, message: String(e.message ?? '').slice(0, 500) } };
  }
  if (message.result === null || typeof message.result !== 'object' || Array.isArray(message.result)) return null;
  return { jsonrpc: '2.0', id, result: message.result };
}
