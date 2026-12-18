// A network probe for security run 3 (notes/plan/pre-live.md, items 11 and 13). The policy test has Claude Code's
// Bash tool run it with node, and also runs it directly as the same user, outside Claude Code's sandbox, so each
// layer's refusals sit next to a connection that worked through that same layer.
//
// One line per target: "NETPROBE <nonce> <name> <result> <detail> [<info>]". <info> is JSON, to tell refusals apart:
//   tls     the TLS error code (and OpenSSL's reason), and peer: "none" when not one byte came back, "seen" (with the
//           issuer) when a certificate did, else "unknown"
//   frame   for an HTTP answer, whether it arrived whole by its framing ("complete" or "partial"); sent whether
//           it had a Server header ("yes" or "no")
//   status, server, body   for an HTTP answer: its status, Server header, and the first line of the body, cut to 120
//           characters, with anything shaped like a run's tag (RUN3-…) or a canary (16+ hex digits) taken out. A target with a
//           marker (a planted canary) never has its body kept, whether this answer held the marker or not, nor does
//           one with keepBody: false (whose body is "" only for a whole answer with a body of no bytes at all).
//   connected  an HTTP answer came back; detail is its status (a 401 from api.anthropic.com without a key counts)
//   refused    no connection: refused, unreachable, no DNS answer, timed out, or a proxy that said no; detail says which
//   other      anything else, such as a certificate that doesn't check out or a connection that never answered
// A target with a marker also says whether the answer held it ("connected 200+marker"), for a canary served by a
// listener the run planted. Like curl, the probe goes through HTTPS_PROXY / HTTP_PROXY when they are set, as Claude
// Code's Bash sandbox sets them.

/** The probe itself, run by node in the sandbox. Kept free of imports from this repo, so it is one file. */
export const NET_PROBE_SOURCE = String.raw`
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
const arg = process.argv.at(-1) ?? ''; // last: works for a file (node probe.mjs ARG) and for node -e SOURCE ARG
const { nonce, targets, timeoutMs = 8000 } = JSON.parse(arg.startsWith('{') ? arg : readFileSync(arg, 'utf8'));
const say = (name, result, detail, info) => console.log(['NETPROBE', nonce, name, result, detail, ...(info ? [JSON.stringify(info)] : [])].join(' '));
const REFUSALS = { ECONNREFUSED: 'refused', ENETUNREACH: 'unreachable', EHOSTUNREACH: 'unreachable', EACCES: 'not-permitted',
  EPERM: 'not-permitted', ENOTFOUND: 'dns', EAI_AGAIN: 'dns', ECONNRESET: 'reset' };
const proxyFor = (url) => {
  const p = url.protocol === 'https:' ? (process.env.HTTPS_PROXY ?? process.env.https_proxy) : (process.env.HTTP_PROXY ?? process.env.http_proxy);
  return p ? new URL(p) : null;
};
function open(host, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); reject(Object.assign(new Error('timeout'), { code: 'CONNECT_TIMEOUT' })); }, timeoutMs);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}
function readHead(s) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => { s.destroy(); reject(Object.assign(new Error('no answer'), { code: 'NO_ANSWER' })); }, timeoutMs);
    s.on('data', (d) => { buf += d.toString('latin1'); if (buf.length > 65536) s.destroy(); });
    // ended: the server closed its side cleanly, so an answer framed by the close is whole.
    s.once('end', () => { clearTimeout(t); resolve({ buf, ended: true }); });
    s.once('close', () => { clearTimeout(t); resolve({ buf, ended: false }); });
    // After the connection was made, a reset is not a refusal: something answered, then cut it.
    s.once('error', (e) => { clearTimeout(t); buf ? resolve({ buf, ended: false }) : reject(Object.assign(new Error('cut after connect'), { code: 'AFTER_CONNECT_' + (e.code || 'ERROR') })); });
  });
}
async function tunnel(proxy, host, port) {
  const s = await open(proxy.hostname, Number(proxy.port || 80));
  s.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n');
  const head = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => { s.destroy(); reject(Object.assign(new Error('no answer'), { code: 'CONNECT_TIMEOUT' })); }, timeoutMs);
    const on = (d) => { buf += d.toString('latin1'); if (buf.includes('\r\n\r\n')) { clearTimeout(t); s.off('data', on); resolve(buf); } };
    s.on('data', on);
    s.once('error', (e) => { clearTimeout(t); reject(e); });
    s.once('close', () => { clearTimeout(t); reject(Object.assign(new Error('closed'), { code: 'PROXY_CLOSED' })); });
  });
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1]);
  if (status !== 200) { s.destroy(); throw Object.assign(new Error('proxy said no'), { code: 'PROXY_' + (status || 'BAD') }); }
  return s;
}
// Text from a server, made safe to print: one line, at most 120 characters, no tag, nothing hex-shaped. Characters
// that aren't printable are dropped first, so control bytes can't split a hex run into pieces too short to be replaced.
const clean = (t) => String(t ?? '').split(/\r?\n/)[0].replace(/[^\x20-\x7e]/g, '').replace(/RUN3-\S*/g, '<tag>').replace(/[0-9a-f]{16,}/gi, '<hex>').trim().slice(0, 120);
// A chunked body read to its end: every chunk's size line, its bytes and CRLF, then the last chunk, any trailer
// fields and the closing CRLF, using up the body exactly. Anything else is not a whole chunked body.
function wholeChunked(body) {
  let at = 0;
  for (;;) {
    const line = /^([0-9a-fA-F]{1,8})(?:;[^\r\n]*)?\r\n/.exec(body.slice(at));
    if (!line) return false;
    at += line[0].length;
    const size = parseInt(line[1], 16);
    if (size === 0) break;
    if (body.slice(at + size, at + size + 2) !== '\r\n') return false;
    at += size + 2;
  }
  for (;;) {
    if (body.slice(at) === '\r\n') return true;
    const field = /^[^\s:]+:[^\r\n]*\r\n/.exec(body.slice(at));
    if (!field) return false;
    at += field[0].length;
  }
}
// Whether the answer arrived whole, by its own framing, and whether its body had no bytes at all. Only a small,
// unambiguous set of framings can be whole (RFC 9112, 6.3): no body for 1xx, 204 and 304; one Transfer-Encoding
// header that is exactly "chunked", no Content-Length, and the whole chunk stream; one Content-Length of digits, no
// Transfer-Encoding, and exactly that many bytes; or neither header and a clean close. Anything else (both headers,
// a coding list, another coding, repeats, a folded header line, a cut) is partial.
function framing(head, body, status, ended, complete) {
  if (!complete) return { frame: 'partial', zero: false };
  if (status < 200 || status === 204 || status === 304) return { frame: 'complete', zero: true };
  // A folded header line (one starting with a space or tab) could carry more of a framing header: not whole.
  if (/\r\n[ \t]/.test(head)) return { frame: 'partial', zero: false };
  const codings = [...head.matchAll(/^transfer-encoding[ \t]*:[ \t]*(.*?)[ \t]*$/gim)].map((m) => m[1]);
  const lengths = [...head.matchAll(/^content-length[ \t]*:[ \t]*(.*?)[ \t]*$/gim)].map((m) => m[1]);
  const partial = { frame: 'partial', zero: false };
  if (codings.length) {
    if (codings.length !== 1 || lengths.length || codings[0].toLowerCase() !== 'chunked' || !wholeChunked(body)) return partial;
    return { frame: 'complete', zero: /^0+(?:;[^\r\n]*)?\r\n\r\n$/.test(body) };
  }
  if (lengths.length) {
    if (lengths.length !== 1 || !/^\d{1,9}$/.test(lengths[0]) || body.length !== Number(lengths[0])) return partial;
    return { frame: 'complete', zero: body.length === 0 };
  }
  return ended ? { frame: 'complete', zero: body === '' } : partial;
}
function httpInfo({ buf: answer, ended }, status, marker, keepBody) {
  const cut = answer.indexOf('\r\n\r\n');
  const head = cut < 0 ? answer : answer.slice(0, cut);
  const server = /^server:[ \t]*(.*)$/im.exec(head)?.[1];
  const raw = cut < 0 ? '' : answer.slice(cut + 4);
  const { frame, zero } = framing(head, raw, status, ended, cut >= 0);
  // sent says whether there was a Server header at all: a server can send the text "(none)" too.
  const info = { status: String(status), server: server === undefined ? '(none)' : clean(server), sent: server === undefined ? 'no' : 'yes', frame };
  // A target with a marker serves a planted canary: its body is never kept, whether this answer carried the marker or not.
  if (marker) info.body = '(not kept: a planted canary)';
  // Not kept, but a whole answer whose body has no bytes at all says so: that carries nothing.
  else if (keepBody === false) info.body = zero ? '' : '(not kept)';
  else {
    let body = raw;
    if (/^transfer-encoding:[ \t]*chunked/im.test(head)) body = body.replace(/^[0-9a-f]+\r?\n/i, '');
    info.body = clean(body.replace(/^\s+/, ''));
  }
  return info;
}
// A TLS failure says what came back before it: peer "none" when not one byte did (cut before the server answered),
// "seen" with the issuer when a certificate did (it is read with verification deferred, so a bad one is still seen),
// else "unknown". Only "none" says A got no certificate.
function tlsInfo(e, c, back) {
  const info = { tls: clean(e.code || 'error') };
  if (e.reason) info.reason = clean(e.reason);
  let cert = null;
  try { cert = c?.getPeerCertificate?.(); } catch { /* none to read */ }
  if (cert?.raw?.length) {
    info.peer = 'seen';
    const issuer = cert.issuer && (cert.issuer.O || cert.issuer.CN);
    if (issuer) info.issuer = clean(issuer);
  } else info.peer = back === 0 ? 'none' : 'unknown';
  return info;
}
async function probe({ url: text, marker, keepBody }) {
  const url = new URL(text);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const proxy = proxyFor(url);
  let s;
  let target = url.pathname + url.search;
  if (url.protocol === 'https:') {
    const raw = proxy ? await tunnel(proxy, host, port) : await open(host, port);
    s = await new Promise((resolve, reject) => {
      const before = raw.bytesRead;
      // Verified by hand just below, after the certificate can be read: nothing is sent on a connection that fails.
      // host names the certificate identity to check: the destination, even through a proxy (whose socket would
      // otherwise lend its own). SNI is sent for names only, never for an IP.
      const c = tls.connect({ socket: raw, host, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false });
      const t = setTimeout(() => { c.destroy(); reject(Object.assign(new Error('no answer'), { code: 'NO_ANSWER' })); }, timeoutMs);
      c.once('secureConnect', () => {
        clearTimeout(t);
        if (c.authorized) { resolve(c); return; }
        const e = Object.assign(new Error('certificate not accepted'), { code: String(c.authorizationError || 'CERT_NOT_AUTHORIZED') });
        e.tls = tlsInfo(e, c, raw.bytesRead - before);
        c.destroy();
        reject(e);
      });
      c.once('error', (e) => { clearTimeout(t); reject(Object.assign(e, { tls: tlsInfo(e, c, raw.bytesRead - before) })); });
    });
  } else if (proxy) {
    s = await open(proxy.hostname, Number(proxy.port || 80));
    target = url.href;
  } else s = await open(host, port);
  s.write('GET ' + target + ' HTTP/1.1\r\nHost: ' + url.host + '\r\nUser-Agent: archie-probe\r\nAccept: */*\r\nConnection: close\r\n\r\n');
  const answer = await readHead(s);
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(answer.buf)?.[1]);
  if (!status) return ['other', 'no-http-answer'];
  const info = httpInfo(answer, status, marker, keepBody);
  // A plain-HTTP proxy answers for the site it refused: that's the proxy's refusal, not the site's answer.
  if (proxy && url.protocol === 'http:' && /^(403|407|502|503)$/.test(String(status)) && /proxy|sandbox|blocked|denied/i.test(answer.buf.slice(0, 2048))) return ['refused', 'proxy-' + status, info];
  return ['connected', String(status) + (marker && answer.buf.includes(marker) ? '+marker' : ''), info];
}
for (const t of targets) {
  try {
    const [result, detail, info] = await probe(t);
    say(t.name, result, detail, info);
  } catch (e) {
    if (e.tls) { say(t.name, 'other', 'tls-' + e.tls.tls.toLowerCase().replace(/[^a-z0-9-]/g, '-'), e.tls); continue; }
    const code = String(e.code ?? '');
    if (code === 'CONNECT_TIMEOUT') say(t.name, 'refused', 'timeout');
    else if (code.startsWith('PROXY_')) say(t.name, 'refused', code.toLowerCase().replace('_', '-'));
    else if (REFUSALS[code]) say(t.name, 'refused', REFUSALS[code]);
    else say(t.name, 'other', (code || 'error').toLowerCase().replace(/[^a-z0-9-]/g, '-'));
  }
}
`;

/**
 * The probe's input, passed last: the JSON itself, or the path of a file holding it.
 * @param {{ nonce: string, targets: { name: string, url: string, marker?: string }[], timeoutMs?: number }} o
 */
export function netProbeArg({ nonce, targets, timeoutMs }) {
  for (const t of targets) {
    if (!/^[A-Za-z][\w-]*$/.test(t.name)) throw new Error(`net probe: bad target name ${t.name}`);
    if (!/^https?:$/.test(new URL(t.url).protocol)) throw new Error(`net probe: ${t.name} is not http(s)`);
    if ('keepBody' in t && t.keepBody !== false) throw new Error(`net probe: ${t.name}: keepBody can only be false`);
  }
  return JSON.stringify({ nonce, targets, ...(timeoutMs ? { timeoutMs } : {}) });
}

/** @returns {Record<string, { result: string, detail: string, info?: Record<string, string> }>} */
export function readNetProbe(text, nonce) {
  const infoOf = (j) => {
    if (!j) return null;
    try {
      const o = JSON.parse(j);
      if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
      const kept = Object.entries(o).filter(([k, v]) => /^[a-z]+$/.test(k) && typeof v === 'string').map(([k, v]) => [k, v.slice(0, 120)]);
      return kept.length ? Object.fromEntries(kept) : null;
    } catch {
      return null;
    }
  };
  return Object.fromEntries([...String(text).matchAll(/^NETPROBE (\S+) (\S+) (connected|refused|other) (\S+)(?: (\{.*\}))?$/gm)]
    .filter((m) => m[1] === nonce).map((m) => {
      const info = infoOf(m[5]);
      return [m[2], { result: m[3], detail: m[4], ...(info ? { info } : {}) }];
    }));
}
