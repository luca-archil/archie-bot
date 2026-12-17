// A read-only list of everything in the shared Archil account, saved before we create anything, so that every
// later step can tell what was already there. Run it on your own computer:
//
//   node deploy/archil-inventory.js
//
// It reads the key from ARCHIL_API_KEY and never prints or saves it. The SDK only ever talks to a gate on this
// computer, which sends GETs of the listings below on to Archil and refuses everything else, so nothing in the
// account can change. The full list goes to a new file in ~/archie-inventory (only you can read it); the screen
// shows a summary with counts only, which is what you send back.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { lstat, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Archil } from 'disk';
import { postgres } from '@archildata/postgres';

export const REGION = 'aws-us-west-2';
const CONTROL = 'https://control.green.us-west-2.aws.prod.archil.com';

// The only requests the gate lets through. Everything else, any other method included, is refused here.
const LISTINGS = [
  /^\/api\/disks$/,
  /^\/api\/disks\/[A-Za-z0-9_-]+\/services$/,
  /^\/api\/sandboxes$/,
  /^\/api\/apps\/postgres\/instances$/,
];
const QUERY = new Set(['limit', 'cursor']);
// Listings that the SDK reads in one answer: a further page there would leave the list short.
const ONE_PAGE = [LISTINGS[1], LISTINGS[3]];

/** A path for messages: disk ids are left out. */
export const shown = (pathname) => pathname.replace(/^\/api\/disks\/[^/]+/, '/api/disks/<id>');

/** The request as a URL relative to the gate, or null when it isn't one of the listings. */
export function allowed(method, rawUrl, prefix = '') {
  if (method !== 'GET' || typeof rawUrl !== 'string' || !rawUrl.startsWith(`${prefix}/`) || rawUrl.startsWith(`${prefix}//`)) return null;
  try {
    const url = new URL(rawUrl.slice(prefix.length), 'http://gate');
    if (url.origin !== 'http://gate') return null;
    return LISTINGS.some((p) => p.test(url.pathname)) && [...url.searchParams.keys()].every((k) => QUERY.has(k)) ? url : null;
  } catch { return null; }
}

/** Where a refused request went, for messages: never its query, never a disk id. */
function where(rawUrl, prefix) {
  if (!rawUrl?.startsWith(`${prefix}/`)) return 'outside the gate';
  try { return shown(new URL(rawUrl.slice(prefix.length), 'http://gate').pathname); } catch { return 'an unreadable path'; }
}

/** A gate on 127.0.0.1 that forwards allowed GETs to `upstream` with the key, and refuses the rest. */
// The gate's address carries a random prefix, so another program on this computer can't use it to read the account.
export async function startGate({ upstream = CONTROL, apiKey, fetchUpstream = fetch }) {
  const origin = new URL(upstream).origin;
  const prefix = `/${randomBytes(16).toString('hex')}`;
  const refused = [];
  const incomplete = [];
  const failed = [];
  const fail = (res, why) => {
    failed.push(why);
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'the inventory gate stopped this answer' }));
  };
  const refuse = (res, why) => {
    refused.push(why);
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'refused: this inventory only reads' }));
  };
  const server = http.createServer(async (req, res) => {
    let url;
    try {
      const body = [];
      for await (const part of req) body.push(part);
      url = allowed(req.method, req.url, prefix);
      if (!url || Buffer.concat(body).length) return refuse(res, `${req.method} ${where(req.url, prefix)}`);
      const dest = new URL(url.pathname + url.search, origin);
      if (dest.origin !== origin) return refuse(res, `${req.method} ${shown(url.pathname)}`);
      url.dest = dest;
    } catch {
      if (!res.headersSent) return refuse(res, 'an unreadable request');
      return undefined;
    }
    const dest = url.dest;
    try {
      const answer = await fetchUpstream(dest.href, {
        method: 'GET', headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
        redirect: 'manual', signal: AbortSignal.timeout(60_000),
      });
      const raw = Buffer.from(await answer.arrayBuffer());
      // Only a plain 200 counts as a listing: a 206 or any other answer could be part of one.
      if (answer.status !== 200) return fail(res, `${shown(url.pathname)} answered HTTP ${answer.status}`);
      if (ONE_PAGE.some((p) => p.test(url.pathname))) {
        let parsed = null;
        try { parsed = JSON.parse(raw.toString('utf8')); } catch { /* the SDK reports it */ }
        if (parsed?.nextCursor || parsed?.next_cursor || parsed?.data?.nextCursor || parsed?.data?.next_cursor) incomplete.push(shown(url.pathname));
      }
      res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
      res.end(raw);
    } catch {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Archil could not be reached' }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}${prefix}`;
  return { base, refused, incomplete, failed, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** A message of our own, safe to print. Anything else is printed as a fixed line. */
export class Stop extends Error {}

const day = (d) => (d instanceof Date ? (Number.isNaN(d.getTime()) ? null : d.toISOString()) : d ?? null);

/** Lists disks (with their services), sandboxes and Postgres databases through the gate. */
export async function listAccount({ base, concurrency = 8 }) {
  // The SDK holds no key: the gate adds it.
  const archil = new Archil({ region: REGION, apiKey: 'held-by-the-gate', baseUrl: base, s3BaseUrl: base, timeout: 60 });
  const disks = await archil.disks.list();
  const services = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, disks.length) }, async () => {
    while (next < disks.length) {
      const disk = disks[next++];
      for (const s of await disk.services.list()) {
        services.push({ id: s.id, name: s.name, diskId: disk.id, status: s.status, template: s.template ?? null, imageId: s.imageId ?? null, createdAt: day(s.createdAt) });
      }
    }
  }));
  const sandboxes = await archil.sandboxes.list();
  const databases = await postgres(archil).list();
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    disks: disks.map((d) => ({ id: d.id, name: d.name, status: d.status, region: d.region ?? null, createdAt: day(d.createdAt) })).sort(byId),
    diskServices: services.sort(byId),
    sandboxes: sandboxes.map((s) => ({
      id: s.id, name: s.name, status: s.status, createdAt: day(s.createdAt),
      diskIds: (s.mounts ?? []).map((m) => m.diskId ?? m.disk?.id ?? m.disk ?? null).filter((x) => typeof x === 'string'),
    })).sort(byId),
    postgres: databases.map((p) => ({ id: p.id, name: p.name ?? null, status: p.status, createdAt: day(p.createdAt) })).sort(byId),
  };
}

/** A folder only you can open: made new with 0700, or an existing one that already is. */
async function privateFolder(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Stop(`${dir} is not a plain folder`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Stop(`${dir} belongs to someone else`);
  if ((st.mode & 0o077) !== 0) throw new Stop(`${dir} can be opened by others; run chmod 700 on it first`);
}

export async function takeInventory({ env = process.env, dir = join(homedir(), 'archie-inventory'), upstream = CONTROL, fetchUpstream, now = () => new Date() } = {}) {
  const apiKey = env.ARCHIL_API_KEY;
  if (!apiKey) throw new Stop('ARCHIL_API_KEY is not set: set it in this terminal first. Nothing was read.');
  if (env.ARCHIL_REGION && env.ARCHIL_REGION !== REGION) throw new Stop(`Only ${REGION} is supported. Nothing was read.`);
  await privateFolder(dir);
  const gate = await startGate({ upstream, apiKey, fetchUpstream });
  let found;
  try {
    found = await listAccount({ base: gate.base });
  } catch (err) {
    // The SDK's message can name a disk: say only where it failed.
    const why = gate.refused.length ? `refused ${gate.refused.join(', ')}` : gate.failed.length ? gate.failed[0] : Number.isInteger(err?.status) ? `Archil answered HTTP ${err.status}` : 'Archil gave no usable answer';
    // The SDK error is left out on purpose: its message can carry what Archil said.
    throw new Stop(`The listing failed, so no file was saved: ${why}`);
  } finally { await gate.close(); }
  if (gate.refused.length) throw new Stop(`Refused ${gate.refused.join(', ')}; no file was saved`);
  if (gate.failed.length) throw new Stop(`${gate.failed[0]}; no file was saved`);
  if (gate.incomplete.length) throw new Stop(`Archil gave more than one page for ${[...new Set(gate.incomplete)].join(', ')}, which this command can't read whole; no file was saved`);
  const at = now().toISOString();
  const inventory = {
    takenAt: at, region: REGION,
    images: 'Archil has no call that lists images: record them from the console',
    ...found,
  };
  const text = `${JSON.stringify(inventory, null, 2)}\n`;
  if (text.includes(apiKey)) throw new Stop('The answer contained the key; no file was saved');
  const file = join(dir, `inventory-${at.replace(/[:.]/g, '-')}.json`);
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(text); } finally { await handle.close(); }
  const summary = {
    takenAt: at, region: REGION,
    counts: { disks: found.disks.length, diskServices: found.diskServices.length, sandboxes: found.sandboxes.length, postgres: found.postgres.length, images: 'not listable' },
    sha256: createHash('sha256').update(text).digest('hex'),
  };
  return { file, summary };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    if (process.argv.length > 2) throw new Stop('This command takes no arguments.');
    const { file, summary } = await takeInventory();
    console.log(`Saved the full inventory, for you only, at ${file}`);
    console.log('Send back only the summary between the lines:');
    console.log('-----');
    console.log(JSON.stringify(summary, null, 2));
    console.log('-----');
  } catch (err) {
    // Only our own messages: one from elsewhere could carry what Archil said.
    console.error(err instanceof Stop ? err.message : 'The inventory stopped on an unexpected error. Nothing was saved.');
    process.exitCode = 1;
  }
}
