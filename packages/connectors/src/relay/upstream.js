// One POST to a tool's MCP address, for the relay. Same rules as safe-fetch (a public machine, the name looked up once and
// checked, no redirects, small answers, short waits), and it reads an event stream too: the messages in it, not more
// than we asked for. The tool's key is added here and goes nowhere else.
import { request } from 'node:https';
import { publicLookup } from '../safe-fetch.js';
import { publicUrl } from '../address.js';

const MAX_BYTES = 1024 * 1024;

/**
 * @param {string} url  the address as recorded for the connection
 * @param {{ headers: Record<string,string>, body: string, timeoutMs?: number, lookup?: Function }} o
 * @returns {Promise<{ status: number, headers: Record<string, any>, messages: string[] }>} messages: the JSON texts it sent
 */
export function post(url, { headers, body = '', method = 'POST', timeoutMs = 30_000, lookup = publicLookup() }) {
  const u = publicUrl(url);
  return new Promise((resolve, reject) => {
    const req = request(u, { method, lookup, agent: false, signal: AbortSignal.timeout(timeoutMs),
      headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
      const parts = [];
      let size = 0;
      res.on('data', (d) => {
        size += d.length;
        if (size > MAX_BYTES) res.destroy(new Error('the answer is too long'));
        else parts.push(d);
      });
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, messages: /^text\/event-stream/i.test(res.headers['content-type'] ?? '') ? events(text) : [text] });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** The data of each event of an event stream. */
export function events(text) {
  const out = [];
  for (const block of text.replace(/\r\n?/g, '\n').split('\n\n')) {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
    if (data.length) out.push(data.join('\n'));
  }
  return out;
}
