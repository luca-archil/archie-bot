// Requests to addresses other people chose (a tool's, and the sign-in addresses it names). They leave from our own
// service, so they only go to public machines: the name is looked up once, checked, and that answer is what's used.
// No redirects, small answers, short waits.
import { request } from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { publicUrl } from './address.js';

const closed = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) closed.addSubnet(net, bits, 'ipv4');
const open6 = new BlockList();
open6.addSubnet('2000::', 3, 'ipv6');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) closed.addSubnet(net, bits, 'ipv6');

/** Is this address one on the public internet? */
export function isPublicIp(ip) {
  const v = isIP(ip);
  if (v === 4) return !closed.check(ip, 'ipv4');
  return v === 6 && open6.check(ip, 'ipv6') && !closed.check(ip, 'ipv6');
}

/** For https.request: the usual lookup, refused if any answer isn't public. */
export const publicLookup = (resolve = dnsLookup) => (host, options, done) => {
  resolve(host, { ...options, all: true }, (err, found) => {
    if (err) return done(err);
    if (!found.length || found.some((a) => !isPublicIp(a.address))) return done(Object.assign(new Error('not a public address'), { code: 'ENOTPUBLIC' }));
    if (options.all) return done(null, found);
    return done(null, found[0].address, found[0].family);
  });
};

/**
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string, timeoutMs?: number, maxBytes?: number }} [o]
 * @returns {Promise<{ status: number, headers: Record<string, any>, text: string }>}  text: '' if it was only headers we needed
 */
export async function safeFetch(url, { method = 'GET', headers = {}, body, timeoutMs = 8000, maxBytes = 256 * 1024 } = {}) {
  const u = publicUrl(url);
  return new Promise((resolve, reject) => {
    const req = request(u, { method, lookup: publicLookup(), agent: false, signal: AbortSignal.timeout(timeoutMs),
      headers: { ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) } }, (res) => {
      const answer = (text) => resolve({ status: res.statusCode, headers: res.headers, text });
      // An event stream stays open; its status and headers are all we ask of it.
      if (/^text\/event-stream/i.test(res.headers['content-type'] ?? '')) { answer(''); res.destroy(); return; }
      const parts = [];
      let size = 0;
      res.on('data', (d) => {
        size += d.length;
        if (size > maxBytes) res.destroy(new Error('the answer is too long'));
        else parts.push(d);
      });
      res.on('end', () => answer(Buffer.concat(parts).toString('utf8')));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
