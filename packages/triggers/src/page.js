import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Agent, request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { tidyLines, wordsOfHtml } from './words.js';

const MAX_BYTES = 256 * 1024;
const MAX_TEXT = 60_000; // kept of a page, to compare the next look with
const MAX_REDIRECTS = 3;
const DEADLINE_MS = 8_000;

// Conservative exclusions based on IANA's special-purpose registries. IPv6 must
// additionally be in the currently allocated global-unicast space.
const blocked = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['168.63.129.16', 32], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(ip, bits, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicAddress(address, family) {
  if (address.includes('%') || isIP(address) !== family) return false;
  const protocol = family === 4 ? 'ipv4' : 'ipv6';
  if (blocked.check(address, protocol) || (family === 6 && !globalV6.check(address, protocol))) return false;
  const local = new BlockList();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const entry of addresses) local.addAddress(entry.address, entry.family.toLowerCase());
  }
  return !local.check(address, protocol);
}

const hostnameOf = (url) => url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
const privateName = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|localdomain|test|invalid|onion|alt|home\.arpa)$/;
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class PageError extends Error {}

export function watchUrl(value, base) {
  if (typeof value !== 'string' || value.length > 2048) throw new PageError('Use a public HTTPS page URL.');
  const url = URL.parse(value, base);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 2048) {
    throw new PageError('Use a public HTTPS page URL on port 443 without sign-in details.');
  }
  const hostname = hostnameOf(url);
  const family = isIP(hostname);
  if (family ? !publicAddress(hostname, family) : !domain.test(hostname) || privateName.test(hostname)) {
    throw new PageError('The page address must be public.');
  }
  url.hash = '';
  return url;
}

async function beforeDeadline(work, signal) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    Promise.resolve().then(work).then(resolve, reject);
    return await promise;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// Absolute DNS names avoid resolver search paths. Test every answer and use only
// the checked address for this socket, retaining the URL hostname for Host and TLS.
async function resolve(url, lookupAll, signal) {
  const hostname = hostnameOf(url);
  const family = isIP(hostname);
  if (family) return { address: hostname, family };

  const addresses = await beforeDeadline(() => lookupAll(hostname + '.', { all: true }), signal);
  if (!addresses.length || addresses.some(({ address, family }) => !publicAddress(address, family))) {
    throw new PageError('The page address must resolve to public IP addresses.');
  }
  return addresses.find((answer) => answer.family === 4) ?? addresses[0];
}

function get(url, { address, family }, signal) {
  // Private agent: no connection reuse, proxy environment, or second DNS lookup.
  const agent = new Agent({ keepAlive: false });
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent, signal, family, autoSelectFamily: false, rejectUnauthorized: true,
      lookup: (_host, _options, callback) => callback(null, address, family),
      maxHeaderSize: 16 * 1024,
      headers: { accept: 'text/html, text/plain, application/xhtml+xml', 'accept-encoding': 'identity', 'user-agent': 'archie-watch/1.0' },
    }, resolve);
    req.once('error', reject);
    req.once('close', () => agent.destroy());
    req.end();
  });
}

async function readPage(response) {
  const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
  const encoding = response.headers['content-encoding']?.toLowerCase();
  if (!['text/plain', 'text/html', 'application/xhtml+xml'].includes(type) || (encoding && encoding !== 'identity')) {
    throw new PageError('The response must be a plain-text or HTML page without compression.');
  }
  if (Number(response.headers['content-length']) > MAX_BYTES) throw new PageError('The page exceeds the size limit.');
  let size = 0;
  const chunks = [];
  for await (const chunk of response) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BYTES) throw new PageError('The page exceeds the size limit.');
    chunks.push(bytes);
  }
  const body = Buffer.concat(chunks, size);
  const raw = createHash('sha256').update(body).digest('hex');
  const source = body.toString('utf8');
  const words = type === 'text/plain' ? tidyLines(source) : wordsOfHtml(source);
  return { hash: `words:${createHash('sha256').update(words).digest('hex')}`, raw, text: words.slice(0, MAX_TEXT).toWellFormed() };
}

/** Fetch a bounded snapshot of a public page: its words, a hash of all of them, and `raw`, the hash of what was sent, as watches kept it before.
 * The optional dependencies are for local stand-ins. */
export function createPageFetcher({ lookupAll = lookup, getResponse = get, timeoutMs = DEADLINE_MS } = {}) {
  return async (source, { admitted = () => true } = {}) => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      let url = watchUrl(source);
      for (let count = 0; count <= MAX_REDIRECTS; count++) {
        signal.throwIfAborted();
        if (!await beforeDeadline(admitted, signal)) throw new PageError('The watch is no longer allowed.');
        const address = await resolve(url, lookupAll, signal);
        signal.throwIfAborted();
        if (!await beforeDeadline(admitted, signal)) throw new PageError('The watch is no longer allowed.');
        signal.throwIfAborted();
        const response = await getResponse(url, address, signal);
        try {
          if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
            url = watchUrl(response.headers.location, url);
          } else {
            if (response.statusCode !== 200) throw new PageError('The page did not return a successful response.');
            return await readPage(response);
          }
        } finally {
          response.destroy();
        }
      }
      throw new PageError('The page redirected too many times.');
    } catch (err) {
      if (err instanceof PageError) throw err;
      throw new PageError(signal.aborted ? 'The page request timed out.' : 'The page could not be fetched.');
    }
  };
}
