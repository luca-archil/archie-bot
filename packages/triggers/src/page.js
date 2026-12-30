import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Agent, request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { linksOfHtml, tidyLines, wordsOfHtml } from './words.js';

const MAX_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;
const DEADLINE_MS = 8_000;
const READ = { bytes: 2 * 1024 * 1024, ms: 15_000, agent: 'archie-pages/1.0' }; // for a bot that reads a page, not a watch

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

/** Its text can be shown to whoever gave the address. */
export class PageError extends Error { ofPage = true; }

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

function get(url, { address, family }, signal, name = 'archie-watch/1.0') {
  // Private agent: no connection reuse, proxy environment, or second DNS lookup.
  const agent = new Agent({ keepAlive: false });
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent, signal, family, autoSelectFamily: false, rejectUnauthorized: true,
      lookup: (_host, _options, callback) => callback(null, address, family),
      maxHeaderSize: 16 * 1024,
      headers: { accept: 'text/html, text/plain, application/xhtml+xml', 'accept-encoding': 'identity', 'user-agent': name },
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
  const words = type === 'text/plain' ? tidyLines(source) : wordsOfHtml(source, { xml: type === 'application/xhtml+xml' });
  return { hash: `words:${createHash('sha256').update(words).digest('hex')}`, raw, text: words };
}

/** The text of a page in the letters it says it is written in, or in UTF-8. */
function lettersOf(body, type) {
  const named = /charset\s*=\s*["']?([\w:-]{1,40})/i;
  const name = named.exec(type)?.[1] ?? named.exec(body.subarray(0, 2048).toString('latin1'))?.[1];
  try { return new TextDecoder(name).decode(body); } catch { return new TextDecoder().decode(body); }
}

/** What a bot gets to read of a page. A long one is cut, not refused: its start is worth reading. */
async function readForBot(response, url) {
  const header = response.headers['content-type'] ?? '';
  const type = header.split(';')[0].trim().toLowerCase();
  const encoding = response.headers['content-encoding']?.toLowerCase();
  const html = ['text/html', 'application/xhtml+xml'].includes(type);
  if (!html && !/^text\/|^application\/(?:[\w.-]+\+)?json$/.test(type)) throw new PageError('That address isn\'t a page of text, so it can\'t be read here: PDFs, pictures and other files don\'t work.');
  if (encoding && encoding !== 'identity') throw new PageError('That site only sends its pages compressed, and those can\'t be read here.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    chunks.push(Buffer.from(chunk));
    size += chunk.length;
    if (size > READ.bytes) break;
  }
  const source = lettersOf(Buffer.concat(chunks).subarray(0, READ.bytes), header);
  return { url: url.href, cut: size > READ.bytes, text: html ? wordsOfHtml(source, { xml: type !== 'text/html' }) : tidyLines(source), links: html ? linksOfHtml(source, url, { xml: type !== 'text/html' }) : [] };
}

/** Fetch a bounded snapshot of a public page: its words, their hash, and `raw`, the hash of what was sent, as watches kept it before.
 * reading: for a bot that opens a page, which gets { url, text, links, cut } instead. notHosts: names, and all under them, that aren't opened either.
 * leaving: asked once, before the first request; false stops it. It may answer too late, so it isn't proof that anything left: sending is, called as the first request goes out. onward: may a redirect be followed to this address? Without it, any that is allowed here.
 * The optional dependencies are for local stand-ins. */
export function createPageFetcher({ lookupAll = lookup, getResponse = get, reading = false, notHosts = [], timeoutMs = reading ? READ.ms : DEADLINE_MS } = {}) {
  const own = notHosts.map((h) => hostnameOf(new URL(`https://${h}`))); // spelled as the asked one is, without a final dot
  const allowedUrl = (...of) => {
    const url = watchUrl(...of);
    if (own.some((h) => hostnameOf(url) === h || hostnameOf(url).endsWith(`.${h}`))) throw new PageError('The page address must be public.');
    return url;
  };
  return async (source, { admitted = () => true, leaving = () => true, sending = () => {}, onward = () => true } = {}) => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      let url = allowedUrl(source);
      for (let count = 0; count <= MAX_REDIRECTS; count++) {
        signal.throwIfAborted();
        if (!await beforeDeadline(admitted, signal)) throw new PageError('The watch is no longer allowed.');
        const address = await resolve(url, lookupAll, signal);
        signal.throwIfAborted();
        if (!await beforeDeadline(admitted, signal)) throw new PageError('The watch is no longer allowed.');
        signal.throwIfAborted();
        if (count === 0 && !await beforeDeadline(leaving, signal)) throw new PageError('The watch is no longer allowed.');
        signal.throwIfAborted();
        if (count === 0) sending(); // nothing may be waited for between this and the request
        const response = await getResponse(url, address, signal, reading ? READ.agent : undefined);
        try {
          if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
            url = allowedUrl(response.headers.location, url);
            if (!onward(url)) throw new PageError(`That address leads on to another one, which was not opened: ${url.href}`);
          } else {
            if (response.statusCode !== 200) throw new PageError(reading ? `The site answered with ${response.statusCode} instead of the page.` : 'The page did not return a successful response.');
            return await (reading ? readForBot(response, url) : readPage(response));
          }
        } finally {
          response.destroy();
        }
      }
      throw new PageError('The page redirected too many times.');
    } catch (err) {
      if (err instanceof PageError) throw err;
      throw Object.assign(new PageError(signal.aborted ? 'The page request timed out.' : 'The page could not be fetched.'), { lost: true }); // it isn't known what the site got
    }
  };
}
