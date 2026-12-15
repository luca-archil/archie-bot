// A local gate in front of Archil for runs on an account that holds other people's resources. The SDK in the
// gate and repro scripts talks to this server and has no key; only the guard can reach the account. It sees
// every request the SDK makes, hidden ones and retries included, and refuses whatever isn't listed here.
//
//   - Creates: only the exact names in the plan, each once. The name must not exist (looked up just before, and
//     "201 created" required: Archil answers 200 with the EXISTING disk when name and settings match).
//   - Changes, exec, pause, delete: only ids a create answered in this run, read from memory and saved to
//     journal.jsonl (fsync) before the SDK sees them. Never by name or list.
//   - A create that is refused or finds something existing: no more creates ("refused").
//   - A create or image build with no clear answer: no more writes of any kind ("unclear").
//   - Everything else (tokens, API keys, network policy of an existing sandbox, ports, shares, branches, disk
//     users, allowed IPs, serverless exec, forks, billing...) has no route here at all.
import { createServer } from 'node:http';
import { openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_NETWORK } from '../../src/index.js';

const DISK_KEYS = new Set(['name', 'rootAttrs']);
const SANDBOX_KEYS = new Set(['name', 'vcpu_count', 'mem_size_mib', 'image_id', 'max_ttl_seconds', 'idle_ttl_seconds',
  'on_timeout', 'network', 'mounts', 'labels']);
const IMAGE_KEYS = new Set(['dockerfile', 'context']);
const MOUNT_KEYS = new Set(['disk_id', 'path', 'read_only', 'conditional']);
const PASS_HEADERS = /^(content-type|accept|user-agent|x-amz-.*|x-archil-.*)$/i;

/** Append-only record of what this run created. Each line is on disk before anything acts on it. */
export function openJournal(file) {
  const entries = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const fd = openSync(file, 'a', 0o600);
  return {
    entries,
    add(entry) {
      const e = { at: new Date().toISOString(), ...entry };
      writeSync(fd, JSON.stringify(e) + '\n');
      fsyncSync(fd);
      entries.push(e);
    },
    /** @param {'disk'|'sandbox'|'image'} kind */
    has: (kind, id) => entries.some((e) => e.op === 'created' && e.kind === kind && e.id === id),
    /** Created and not yet deleted. Images have no delete call. */
    open: () => entries.filter((e) => e.op === 'created' && e.kind !== 'image'
      && !entries.some((d) => d.op === 'deleted' && d.kind === e.kind && d.id === e.id)),
    /** Creates with no recorded outcome: the process died in between. */
    pending: () => entries.filter((e) => e.op === 'intent'
      && !entries.some((d) => ['created', 'refused', 'unclear'].includes(d.op) && d.kind === e.kind && d.name === e.name)),
    close: () => closeSync(fd),
  };
}

/**
 * @param {object} o
 * @param {string} o.target    Archil control plane base URL
 * @param {string} o.s3Target  Archil S3 base URL (one PUT of the test profile file)
 * @param {string} o.apiKey
 * @param {ReturnType<typeof openJournal>} o.journal
 * @param {{ disks: string[], sandboxes: string[] }} o.plan   the exact names that may be created
 * @param {{ disks: {id: string}[], sandboxes: {id: string}[] }} o.before   the inventory taken before the run
 * @param {boolean} [o.cleanupOnly]   no creates, starts or exec
 * @param {number} [o.timeoutMs]
 */
export async function startGuard({ target, s3Target, apiKey, journal, plan, before, cleanupOnly = false, timeoutMs = 300_000 }) {
  let halted = cleanupOnly ? { level: 'refused', why: 'cleanup only' } : null;
  const halt = (level, why) => {
    if (halted?.level !== 'unclear') halted = { level, why };
    journal.add({ op: 'halt', level, why });
  };
  const preexisting = { disk: new Set(before.disks.map((d) => d.id)), sandbox: new Set(before.sandboxes.map((s) => s.id)) };
  const uploads = new Map();
  const refused = [];
  class Refuse extends Error {}
  const refuse = (why) => { throw new Refuse(why); };

  const call = async (method, url, { headers = {}, body, auth = true } = {}) => fetch(url, {
    method, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    headers: { ...headers, ...(auth ? { authorization: `Bearer ${apiKey}` } : {}) },
  });
  const onlyKeys = (o, allowed, what) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) refuse(`${what}: not an object`);
    for (const k of Object.keys(o)) if (!allowed.has(k)) refuse(`${what}: "${k}" is not allowed`);
  };
  const mine = (kind, id) => {
    if (!journal.has(kind, id)) refuse(`${kind} ${id} was not created by this run`);
    if (preexisting[kind]?.has(id)) refuse(`${kind} ${id} existed before this run`);
  };
  const checkMounts = (mounts) => {
    for (const m of mounts ?? []) { onlyKeys(m, MOUNT_KEYS, 'mount'); mine('disk', m.disk_id); }
  };
  const canWrite = () => { if (halted?.level === 'unclear') refuse(`stopped: ${halted.why}`); };
  const canCreate = () => { if (halted) refuse(`stopped: ${halted.why}`); };

  /** Forward a create and decide from the real status whether something new now exists. */
  async function create({ kind, name, url, body, created, idOf }) {
    const outcome = (op, level, why) => { journal.add({ op, kind, name, why }); halt(level, `${kind} ${name}: ${why}`); };
    journal.add({ op: 'intent', kind, name });
    let res;
    let text;
    try {
      res = await call('POST', url, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      text = await res.text();
    } catch (err) {
      outcome('unclear', 'unclear', `no clear answer (${err.name}: ${err.cause?.code ?? err.message})`);
      throw err;
    }
    let json = null;
    try { json = JSON.parse(text); } catch { /* handled as unclear below unless refused */ }
    if (res.status >= 400 && res.status < 500 && res.status !== 408) outcome('refused', 'refused', `HTTP ${res.status} ${json?.code ?? ''}`.trim());
    else if (kind === 'disk' && res.status === 200) outcome('refused', 'refused', 'HTTP 200: it already existed; not ours');
    else {
      const id = json?.success === true ? idOf(json) : null;
      if (res.status !== created || typeof id !== 'string' || !id) outcome('unclear', 'unclear', `HTTP ${res.status} without a clear new id`);
      else if (preexisting[kind]?.has(id)) outcome('refused', 'refused', `${id} was in the inventory before this run; not ours`);
      else if (!journal.has(kind, id)) journal.add({ op: 'created', kind, id, name });
    }
    return { status: res.status, text, json };
  }

  async function mustNotExist(kind, name) {
    const res = await call('GET', `${target}/api/${kind === 'disk' ? 'disks' : 'sandboxes'}?name=${encodeURIComponent(name)}`);
    const json = res.status === 200 ? await res.json() : null;
    const list = kind === 'disk' ? json?.data : json?.data?.sandboxes;
    if (!Array.isArray(list)) refuse(`could not check whether ${kind} ${name} exists (HTTP ${res.status})`);
    if (list.length) {
      halt('refused', `${kind} ${name} already exists`);
      refuse(`${kind} ${name} already exists; not adopting it`);
    }
  }

  async function handle(req, raw) {
    const url = new URL(req.url, 'http://guard');
    const p = url.pathname;
    const at = `${req.method} ${p}`;
    const json = () => { try { return JSON.parse(raw.toString('utf8')); } catch { return refuse('body is not JSON'); } };
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => PASS_HEADERS.test(k)));
    const pass = async (dest, opts = {}) => {
      const res = await call(req.method, dest, { headers, body: raw.length ? raw : undefined, ...opts });
      return { status: res.status, text: await res.text(), type: res.headers.get('content-type') };
    };
    const upstream = `${target}${p}${url.search}`;
    let m;

    if (req.method === 'GET' && /^\/api\/(disks|sandboxes)(\/[A-Za-z0-9-]+)?$|^\/api\/images\/[0-9a-f]{64}$/.test(p)) return pass(upstream);
    for (const [k] of url.searchParams) if (k !== 'wait') refuse(`query "${k}" is not allowed on ${at}`);

    if (at === 'POST /api/disks') {
      canCreate();
      const body = json();
      onlyKeys(body, DISK_KEYS, 'disk');
      if (!plan.disks.includes(body.name)) refuse(`disk name ${body.name} is not in the plan`);
      if (journal.entries.some((e) => e.op === 'intent' && e.kind === 'disk' && e.name === body.name)) refuse(`disk ${body.name} was already requested once`);
      await mustNotExist('disk', body.name);
      canCreate();
      return create({ kind: 'disk', name: body.name, url: upstream, body, created: 201, idOf: (j) => j.data?.diskId });
    }
    if (at === 'POST /api/sandboxes') {
      canCreate();
      const body = json();
      onlyKeys(body, SANDBOX_KEYS, 'sandbox');
      if (!plan.sandboxes.includes(body.name)) refuse(`sandbox name ${body.name} is not in the plan`);
      if (journal.entries.some((e) => e.op === 'intent' && e.kind === 'sandbox' && e.name === body.name)) refuse(`sandbox ${body.name} was already requested once`);
      mine('image', body.image_id);
      checkMounts(body.mounts);
      if (!isDeepStrictEqual(body.network, JSON.parse(JSON.stringify(DEFAULT_NETWORK)))) refuse('sandbox network policy is not the production one');
      await mustNotExist('sandbox', body.name);
      canCreate();
      return create({ kind: 'sandbox', name: body.name, url: upstream, body, created: 202, idOf: (j) => j.data?.sandbox_id });
    }
    if (at === 'POST /api/images') {
      canCreate();
      const body = json();
      onlyKeys(body, IMAGE_KEYS, 'image');
      // Image ids are derived from the build's content. The Dockerfile carries this run's id, so the content (and
      // the id) is new; the SDK may repeat the same request, which Archil answers with the same id.
      const name = `archie-image-${plan.runId}`;
      if (!body.dockerfile?.includes(`archie.run=${plan.runId}`)) refuse("the Dockerfile doesn't carry this run's id");
      const r = await create({ kind: 'image', name, url: upstream, body, created: 202, idOf: (j) => j.data?.image_id });
      const ids = new Set(journal.entries.filter((e) => e.op === 'created' && e.kind === 'image').map((e) => e.id));
      if (ids.size > 1) halt('unclear', 'more than one image id for this run');
      return r;
    }
    if (at === 'POST /api/images/contexts') {
      canCreate();
      const r = await pass(upstream);
      let j = null;
      try { j = JSON.parse(r.text); } catch { /* passed on as is */ }
      if (j?.data?.upload_url) { // send the upload through here too, to exactly the URL Archil gave
        const key = String(uploads.size + 1);
        uploads.set(key, j.data.upload_url);
        j.data.upload_url = `${base}/upload/${key}`;
        r.text = JSON.stringify(j);
      }
      return r;
    }
    if ((m = /^PUT \/upload\/(\d+)$/.exec(at)) && uploads.has(m[1])) {
      canCreate();
      const hop = ['host', 'connection', 'content-length', 'transfer-encoding'];
      const given = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !hop.includes(k)));
      return pass(uploads.get(m[1]), { auth: false, headers: given });
    }
    if ((m = /^PUT \/s3\/(dsk-[A-Za-z0-9]+)\/profile\/index\.md$/.exec(at))) {
      canCreate();
      mine('disk', m[1]);
      return pass(`${s3Target}${p.slice('/s3'.length)}`);
    }
    if ((m = /^POST \/api\/sandboxes\/([A-Za-z0-9-]+)\/(connections|start|stop|pause|resume)$/.exec(at))) {
      canWrite();
      if (m[2] !== 'stop') canCreate();
      mine('sandbox', m[1]);
      if (raw.length) {
        const body = json();
        onlyKeys(body, new Set(m[2] === 'start' ? ['mounts'] : []), m[2]);
        checkMounts(body.mounts);
      }
      return pass(upstream);
    }
    if ((m = /^DELETE \/api\/(disks|sandboxes)\/([A-Za-z0-9-]+)$/.exec(at))) {
      canWrite();
      const kind = m[1] === 'disks' ? 'disk' : 'sandbox';
      mine(kind, m[2]);
      const r = await pass(upstream);
      if ((r.status >= 200 && r.status < 300) || r.status === 404) journal.add({ op: 'deleted', kind, id: m[2], status: r.status });
      return r;
    }
    return refuse(`no route for ${at}`);
  }

  const server = createServer(async (req, res) => {
    const reply = (status, text, type = 'application/json') => {
      res.writeHead(status, status === 204 ? {} : { 'content-type': type });
      res.end(status === 204 ? undefined : text);
    };
    const path = req.url.split('?')[0];
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const r = await handle(req, Buffer.concat(chunks));
      if (req.method !== 'GET') journal.add({ op: 'call', method: req.method, path, status: r.status });
      reply(r.status, r.text, r.type ?? undefined);
    } catch (err) {
      const why = err instanceof Refuse ? err.message : `no answer from Archil: ${err.cause?.code ?? err.message}`;
      if (err instanceof Refuse) { refused.push(why); journal.add({ op: 'blocked', method: req.method, path, why }); }
      // 403 for a refusal and for a lost write, so the SDK doesn't retry it; 502 (retried) only for reads.
      reply(err instanceof Refuse || req.method !== 'GET' ? 403 : 502, JSON.stringify({ success: false, error: `guard: ${why}`, code: 'archie_guard' }));
    }
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: base,
    s3Url: `${base}/s3`,
    refused,
    halted: () => halted,
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
}

/** Every disk and sandbox in the account, all pages, with GET requests only. */
export async function inventory({ target, apiKey }) {
  const all = async (kind) => {
    const items = [];
    const seen = new Set();
    let cursor = null;
    do {
      const q = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
      const res = await fetch(`${target}/api/${kind}?${q}`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(60_000) });
      if (res.status !== 200) throw new Error(`inventory: listing ${kind} answered HTTP ${res.status}`);
      const body = await res.json();
      const page = kind === 'disks' ? body.data : body.data?.sandboxes;
      if (!Array.isArray(page)) throw new Error(`inventory: unexpected answer listing ${kind}`);
      for (const x of page) {
        const id = kind === 'disks' ? x.id : x.sandbox_id;
        if (typeof id !== 'string' || typeof x.name !== 'string') throw new Error(`inventory: a ${kind} entry without id or name`);
        items.push({ id, name: x.name });
      }
      cursor = body.nextCursor ?? null;
      if (cursor && seen.has(cursor)) throw new Error(`inventory: listing ${kind} repeats a page`);
      seen.add(cursor);
    } while (cursor);
    return items;
  };
  return { at: new Date().toISOString(), disks: await all('disks'), sandboxes: await all('sandboxes') };
}
