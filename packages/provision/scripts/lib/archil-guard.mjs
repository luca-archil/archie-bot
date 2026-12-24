// A local gate in front of Archil for runs on an account that holds other people's resources. The SDK in the
// gate and repro scripts talks to this server and has no key; only the guard can reach the account. It sees
// every request the SDK makes, hidden ones and retries included, and refuses whatever isn't listed here.
//
//   - Disks and sandboxes: only the exact names in the plan, each once. The name must not exist (looked up just
//     before, and "201 created" required: Archil answers 200 with the EXISTING disk when name and settings match).
//   - Image: Archil reuses or rebuilds an existing image when the Dockerfile and context match, and has no
//     create-only option. So the guard makes a random 256-bit value for this run and requires it in both (it opens
//     the uploaded archive to check), and sends ONE build request. The first answer must look new (building, never
//     built, created just now) and name the source Archil should compute from exactly what we sent. After that
//     only GETs of that image id go out: when the SDK repeats its request, the guard answers from a GET. A failed
//     or interrupted build ends the run. Every image answer is checked before it is passed on.
//   - Changes, exec, pause, delete: only ids a create answered in this run, read from memory and saved to
//     journal.jsonl (fsync) before the SDK sees them. Never by name or list.
//   - A create that is refused or finds something existing: no more creates ("refused").
//   - A create or image build with no clear answer: no more writes of any kind ("unclear").
//   - Network: every sandbox gets the production policy, except run 3's control sandbox C (plan.controlSandbox),
//     which gets exactly the open one and no disks. The policy of another sandbox of this run may be read, and replaced by the
//     production one, or by that one and a made-up tool's rule (withOldTool, with a random id as the key), nothing else.
//   - Mounts: when the plan lists them, each disk goes only into its own sandbox, at its own path, read-only as
//     planned. Checked on what is asked for (create, start) and on what Archil reports before code runs.
//   - Reads: one disk or sandbox, by an id this run created. No lists, no one else's ids (the operator's own
//     inventory and name checks don't go through here).
//   - Serverless exec: only on a profile disk this run created, and only the exact command fileWriteCommand
//     (src/shell.js) makes to write profile/index.md (as RUN_USER, mode 600, at most 1 KiB, due to start within
//     START_WITHIN_S), forwarded as checked JSON with no query. That is how the
//     operator writes the test profile from outside the sandbox, on the control host the key reaches.
//   - Everything else (tokens, API keys, any other network policy, ports, shares, branches, disk
//     users, allowed IPs, any other exec, forks, billing...) has no route here at all.
import { createServer } from 'node:http';
import { openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { DEFAULT_NETWORK, RUN_USER, START_WITHIN_S, fileWriteCommand, withOldTool } from '../../src/index.js';

const DISK_KEYS = new Set(['name', 'rootAttrs']);
// No env, credential or token fields: the guard refuses them on a create. Labels are the caller's own values, so
// this list alone can't prove a body is secret-free; the harness puts only ids and the run nonce there.
const SANDBOX_KEYS = new Set(['name', 'vcpu_count', 'mem_size_mib', 'image_id', 'max_ttl_seconds', 'idle_ttl_seconds',
  'on_timeout', 'network', 'mounts', 'labels']);
const IMAGE_KEYS = new Set(['dockerfile', 'context']);
// Egress allowed, no allow or deny lists: only run 3's control sandbox C may ask for it (plan.controlSandbox).
const OPEN_NETWORK = Object.freeze({ egress: Object.freeze({ default: 'allow' }) });
// C runs one probe session: created, connected, stopped. It is never started, paused or resumed.
const C_LIMITS = Object.freeze({ maxTtlSeconds: 900, idleTtlSeconds: 300, vcpuCount: 2, memSizeMiB: 4096 });
const MOUNT_KEYS = new Set(['disk_id', 'path', 'read_only', 'conditional']);
const PASS_HEADERS = /^(content-type|accept|user-agent)$/;
const IMAGE_STATES = ['building', 'ready', 'failed'];
const CLOCK_SKEW_MS = 120_000;
const ID_RE = { disk: /^dsk-[0-9a-f]{16}$/, sandbox: /^[A-Za-z0-9-]{8,64}$/, image: /^[0-9a-f]{64}$/ };
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
/** The data of a successful answer, or null. Nothing in it is checked yet: every field used needs its own type check. */
const dataOf = (text) => { const j = parse(text); return isObject(j) && j.success === true ? j.data ?? null : null; };
/** The same text for the same value, whatever the order of its keys. */
const canonical = (x) => JSON.stringify(x, (_k, v) => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/**
 * Why a request failed, safe to log: the underlying code, and the text only of the HTTP library's own errors when it
 * holds no address. Other messages can quote a URL, and an upload URL carries a signature.
 */
export function causeOf(err) {
  const c = err?.cause ?? err;
  const code = typeof c?.code === 'string' ? c.code : c?.name ?? 'unknown';
  return code.startsWith('UND_ERR_') && /^[\w ,.'()-]{1,200}$/.test(c.message) ? `${code}: ${c.message}` : code;
}

/**
 * Why we can't send these headers with a body of `size` bytes, or null. Names only, never values: they can be signed.
 * The HTTP library the SDK brings in also serves this process's own fetch. It refuses the headers listed here.
 */
export function uploadHeaderProblem(headers, size) {
  const seen = new Set();
  for (const [name, value] of Object.entries(headers)) {
    const k = name.toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(k)) return 'the upload address wants a header with an unusable name';
    if (seen.has(k)) return `the upload address wants the header ${k} twice`;
    seen.add(k);
    if (['expect', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade'].includes(k)) return `the upload address wants the header ${k}, which can't be sent from here`;
    if (k === 'content-length' && !(/^\d+$/.test(value) && Number(value) === size)) return "the upload address wants a content-length that isn't the size of our build context";
    try { new Headers({ [k]: value }); } catch { return `the upload address wants the header ${k} with a value that can't be sent`; }
  }
  return null;
}

/** The `source` Archil gives a Dockerfile image: a hash of the Dockerfile, a NUL, and the context as sent. */
export const imageSource = (dockerfile, context) => `dockerfile@sha256:${sha256(`${dockerfile}\0${context}`)}`;

/** The text of one regular file at the top of a .tar.gz, or null. */
export function fileInArchive(gz, name) {
  let tar;
  try { tar = gunzipSync(gz, { maxOutputLength: 1 << 30 }); } catch { return null; }
  for (let at = 0; at + 512 <= tar.length;) {
    const field = (from, len) => tar.toString('latin1', at + from, at + from + len).split('\0')[0];
    const size = parseInt(field(124, 12), 8) || 0;
    if (field(0, 100) === name && ['0', ''].includes(field(156, 1))) return tar.toString('utf8', at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

/**
 * Append-only record of what this run created. Each line is on disk before anything acts on it.
 * @param {{ fresh?: boolean }} [o]  fresh: the file must not exist yet
 */
export function openJournal(file, { fresh = false } = {}) {
  const entries = !fresh && existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const fd = openSync(file, fresh ? 'ax' : 'a', 0o600);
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
    nameOf: (kind, id) => entries.find((e) => e.op === 'created' && e.kind === kind && e.id === id)?.name,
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
 * @param {string} o.apiKey
 * @param {ReturnType<typeof openJournal>} o.journal
 * @param {{ disks: string[], profileDisks: string[], sandboxes: string[],
 *   mounts?: Record<string, Record<string, { path: string, readOnly: boolean }>> }} o.plan
 *   the exact names that may be created, and, per sandbox name, the disks it may mount
 * @param {{ disks: {id: string}[], sandboxes: {id: string}[] }} o.before   the inventory taken before the run
 * @param {boolean} [o.cleanupOnly]   no creates, starts or exec
 * @param {number} [o.execLimit]      how many profile writes may be sent in this run
 * @param {number} [o.timeoutMs]
 */
export async function startGuard({ target, apiKey, journal, plan, before, cleanupOnly = false, execLimit = Infinity, timeoutMs = 300_000 }) {
  let execsLeft = execLimit;
  let halted = cleanupOnly ? { level: 'refused', why: 'cleanup only' } : null;
  const execs = new Set(); // ids of profile writes still running when Archil answered
  const halt = (level, why) => {
    if (halted?.level !== 'unclear') halted = { level, why };
    journal.add({ op: 'halt', level, why });
  };
  const preexisting = { disk: new Set(before.disks.map((d) => d.id)), sandbox: new Set(before.sandboxes.map((s) => s.id)) };
  const reserved = new Set();   // names claimed by a create, taken before anything is awaited
  const imageNonce = randomBytes(32).toString('hex');
  const imageName = `archie-image-${imageNonce}`;
  let imageBody = null;         // sha256 of the one build request this run sends
  let source = null;            // what Archil must say that image was built from
  let context = null;           // { sha256, size, url, headers, done }
  const refused = [];
  class Refuse extends Error {}
  const refuse = (why) => { throw new Refuse(why); };

  const call = async (method, url, { headers = {}, body, auth = true } = {}) => fetch(url, {
    method, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    headers: { ...headers, ...(auth ? { authorization: `Bearer ${apiKey}` } : {}) },
  });
  const onlyKeys = (o, allowed, what) => {
    if (!isObject(o)) refuse(`${what}: not an object`);
    for (const k of Object.keys(o)) if (!allowed.has(k)) refuse(`${what}: "${k}" is not allowed`);
  };
  const mine = (kind, id) => {
    if (!journal.has(kind, id)) refuse(`${kind} ${id} was not created by this run`);
    if (preexisting[kind]?.has(id)) refuse(`${kind} ${id} existed before this run`);
    const name = journal.nameOf(kind, id);
    if (kind !== 'image' && !plan[kind === 'disk' ? 'disks' : 'sandboxes'].includes(name)) refuse(`${kind} ${id} (${name}) is not in the plan`);
  };
  const reserve = (kind, name) => {
    if (reserved.has(name) || journal.entries.some((e) => e.op === 'intent' && e.kind === kind && e.name === name)) refuse(`${kind} ${name} was already requested once`);
    reserved.add(name);
  };
  const readOwnedSandbox = async (id) => {
    const res = await call('GET', `${target}/api/sandboxes/${id}`);
    const s = res.status === 200 ? dataOf(await res.text()) : null;
    if (!isObject(s) || s.sandbox_id !== id || s.name !== journal.nameOf('sandbox', id)) refuse(`sandbox ${id} could not be checked before use`);
    return s;
  };
  /** The sandbox must mount only disks from this run before the guard lets code execute. */
  const checkLive = async (id) => {
    const s = await readOwnedSandbox(id);
    // Archil leaves mounts out of its read of a sandbox without disks. Taken as none only for control C, by the id this
    // run recorded creating it with, and only if we asked it to mount nothing. null or anything else still refuses.
    const bareC = s.mounts === undefined && plan.controlSandbox !== undefined && s.sandbox_id === id && !preexisting.sandbox.has(id)
      && journal.entries.some((e) => e.op === 'created' && e.kind === 'sandbox' && e.id === id && e.name === plan.controlSandbox && e.noMounts === true);
    const mounts = bareC ? [] : s.mounts;
    if (!Array.isArray(mounts)) refuse(`sandbox ${id} could not be checked before use: no mount information`);
    for (const m of mounts) {
      if (!isObject(m) || typeof m.disk_id !== 'string') refuse(`sandbox ${id} could not be checked before use: malformed mount`);
      mine('disk', m.disk_id);
      if (m.subdirectory !== undefined && m.subdirectory !== null && m.subdirectory !== '') refuse(`sandbox ${id} mounts part of disk ${m.disk_id}`);
      fits(s.name, m);
    }
    return JSON.stringify(mounts.map(canonical).sort());
  };
  /** A disk goes only into the sandbox the plan gives it, at that path, read-only if planned so. */
  const fits = (sandboxName, m) => {
    if (!plan.mounts) return;
    const disk = journal.nameOf('disk', m.disk_id);
    const want = plan.mounts[sandboxName]?.[disk];
    if (!want) refuse(`disk ${m.disk_id} (${disk}) is not planned for sandbox ${sandboxName}`);
    if (m.path !== want.path || (m.read_only === true) !== want.readOnly) refuse(`disk ${m.disk_id} (${disk}) must be at ${want.path}${want.readOnly ? ', read-only' : ''}`);
  };
  const checkMounts = (mounts, sandboxName) => {
    if (mounts !== undefined && !Array.isArray(mounts)) refuse('mounts: not a list');
    for (const m of mounts ?? []) { onlyKeys(m, MOUNT_KEYS, 'mount'); mine('disk', m.disk_id); fits(sandboxName, m); }
  };
  const canWrite = () => { if (halted?.level === 'unclear') refuse(`stopped: ${halted.why}`); };
  const canCreate = () => { if (halted) refuse(`stopped: ${halted.why}`); };

  /**
   * Read our image and check the answer before anyone uses it. An answer that isn't about our image, or makes no
   * sense, stops every write. A failed build stops every create. A server error is only passed on.
   */
  async function readImage(id) {
    mine('image', id);
    const res = await call('GET', `${target}/api/images/${id}`);
    const text = await res.text();
    if (res.status === 429 || res.status >= 500) return { status: res.status, text, image: null };
    const image = dataOf(text);
    const wrong = res.status !== 200 ? `HTTP ${res.status}`
      : !isObject(image) ? 'no image in the answer'
        : image.image_id !== id ? `it names image ${image.image_id}`
          : !IMAGE_STATES.includes(image.status) ? `status ${image.status}`
            : image.source !== source ? `source ${image.source}` : null;
    if (wrong) {
      halt('unclear', `image ${id}: ${wrong}`);
      refuse(`image ${id}: ${wrong}`);
    }
    if (image.status === 'failed' && !halted) halt('refused', `the image build failed (${typeof image.failure_reason === 'string' ? image.failure_reason : 'no reason given'}); it is not requested again`);
    return { status: 200, text, image };
  }

  /** Forward a create and decide from the real status whether something new now exists. */
  async function create({ kind, name, url, body, created, idOf, odd = () => null, existed = () => null, record = {} }) {
    const outcome = (op, level, why) => { journal.add({ op, kind, name, why }); halt(level, `${kind} ${name}: ${why}`); };
    journal.add({ op: 'intent', kind, name });
    const sentAt = Date.now();
    let res;
    let text;
    try {
      res = await call('POST', url, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      text = await res.text();
    } catch (err) {
      outcome('unclear', 'unclear', `no clear answer (${err.name}: ${causeOf(err)})`);
      throw err;
    }
    const { status } = res;
    const json = parse(text);
    const data = dataOf(text);
    const denied = isObject(json) && json.success === false && typeof json.error === 'string' && json.error !== ''
      && (json.code === undefined || typeof json.code === 'string');
    // A refusal counts only as Archil words one. Anything else leaves open what happened, so nothing is written after it.
    if (status >= 400 && status < 500 && status !== 408 && denied) {
      outcome('refused', 'refused', `HTTP ${status} ${json.code ?? ''}`.trim());
      return { status, text };
    }
    if (kind === 'disk' && status === 200 && isObject(data) && typeof data.diskId === 'string' && ID_RE.disk.test(data.diskId)) outcome('refused', 'refused', 'HTTP 200: it already existed; not ours');
    else {
      // The status and the shape of the answer come first; only a complete answer is looked at any further.
      const id = status === created && isObject(data) ? idOf(data) : null;
      if (typeof id !== 'string' || !ID_RE[kind].test(id)) outcome('unclear', 'unclear', `HTTP ${status} without a clear new id`);
      else if (odd(data)) outcome('unclear', 'unclear', odd(data));
      else if (preexisting[kind]?.has(id)) outcome('refused', 'refused', `${id} was in the inventory before this run; not ours`);
      else {
        const old = existed(data, sentAt);
        if (old) outcome('refused', 'refused', `${old}; not ours`);
        else {
          journal.add({ op: 'created', kind, id, name, ...record });
          return { status, text };
        }
      }
    }
    // The caller never sees an id that isn't ours, or may not be.
    return refuse(halted.why);
  }

  async function mustNotExist(kind, name) {
    const res = await call('GET', `${target}/api/${kind === 'disk' ? 'disks' : 'sandboxes'}?name=${encodeURIComponent(name)}`);
    const data = res.status === 200 ? dataOf(await res.text()) : null;
    const list = kind === 'disk' ? data : data?.sandboxes;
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

    if ((m = /^GET \/api\/(disks|sandboxes)\/([A-Za-z0-9-]+)$/.exec(at))) {
      if (url.search) refuse(`query is not allowed on ${at}`);
      const kind = m[1] === 'disks' ? 'disk' : 'sandbox';
      if (!journal.has(kind, m[2])) refuse(`${kind} ${m[2]} was not created by this run; not read`);
      return pass(upstream);
    }
    if (req.method === 'GET' && /^\/api\/(disks|sandboxes)\/?$/.test(p)) refuse('lists are not read through the guard');
    if ((m = /^GET \/api\/images\/([0-9a-f]{64})$/.exec(at)) && !url.search) return readImage(m[1]);
    for (const [k] of url.searchParams) if (k !== 'wait') refuse(`query "${k}" is not allowed on ${at}`);

    if (at === 'POST /api/disks') {
      canCreate();
      const body = json();
      onlyKeys(body, DISK_KEYS, 'disk');
      if (!plan.disks.includes(body.name)) refuse(`disk name ${body.name} is not in the plan`);
      reserve('disk', body.name);
      await mustNotExist('disk', body.name);
      canCreate();
      return create({ kind: 'disk', name: body.name, url: upstream, body, created: 201, idOf: (d) => d.diskId });
    }
    if (at === 'POST /api/sandboxes') {
      canCreate();
      const body = json();
      onlyKeys(body, SANDBOX_KEYS, 'sandbox');
      if (!plan.sandboxes.includes(body.name)) refuse(`sandbox name ${body.name} is not in the plan`);
      if (!body.image_id) refuse("a sandbox must name this run's image"); // else Archil uses its default image
      mine('image', body.image_id);
      checkMounts(body.mounts, body.name);
      if (body.name === plan.controlSandbox) {
        // Control sandbox C (run 3): the open network, exactly, and no disk at all. Archil's answer is passed on
        // as it is; a refusal stops further creates, so nothing else is tried.
        if (!isDeepStrictEqual(body.network, JSON.parse(JSON.stringify(OPEN_NETWORK)))) refuse('control sandbox C takes exactly the open network policy');
        if (body.mounts !== undefined && !(Array.isArray(body.mounts) && body.mounts.length === 0)) refuse('control sandbox C takes no disks');
        // A short, small, single session: a set lifetime and no more than the production shape.
        const within = (k, most) => Number.isInteger(body[k]) && body[k] > 0 && body[k] <= most;
        if (!within('max_ttl_seconds', C_LIMITS.maxTtlSeconds)) refuse(`control sandbox C needs max_ttl_seconds of at most ${C_LIMITS.maxTtlSeconds}`);
        for (const [k, most] of [['idle_ttl_seconds', C_LIMITS.idleTtlSeconds], ['vcpu_count', C_LIMITS.vcpuCount], ['mem_size_mib', C_LIMITS.memSizeMiB]])
          if (body[k] !== undefined && !within(k, most)) refuse(`control sandbox C takes ${k} of at most ${most}`);
      } else if (!isDeepStrictEqual(body.network, JSON.parse(JSON.stringify(DEFAULT_NETWORK)))) refuse('sandbox network policy is not the production one');
      const { image } = await readImage(body.image_id);
      if (image?.status !== 'ready') refuse(`image ${body.image_id} is not ready`);
      reserve('sandbox', body.name);
      await mustNotExist('sandbox', body.name);
      canCreate();
      return create({ kind: 'sandbox', name: body.name, url: upstream, body, created: 202,
        idOf: (d) => (d.name === body.name ? d.sandbox_id : null),
        // What we asked C to mount, so a read of it that leaves the field out can be taken as nothing (checkLive).
        record: body.name === plan.controlSandbox ? { noMounts: body.mounts === undefined || (Array.isArray(body.mounts) && body.mounts.length === 0) } : {} });
    }
    if (at === 'POST /api/images') {
      canCreate();
      const body = json();
      onlyKeys(body, IMAGE_KEYS, 'image');
      if (url.search) refuse('a build request takes no options');
      if (!body.dockerfile?.endsWith(`\nLABEL archie.run=${imageNonce}\n`)) refuse("the Dockerfile doesn't carry this run's random value");
      if (!context?.done || body.context !== `sha256:${context.sha256}`) refuse("the build context isn't the one this run uploaded");
      const digest = sha256(raw);
      const ours = journal.entries.find((e) => e.op === 'created' && e.kind === 'image');
      // The one allowance, used up here: before anything is awaited or sent, and never given back.
      if (!imageBody && !journal.entries.some((e) => e.op === 'intent' && e.kind === 'image')) {
        imageBody = digest;
        source = imageSource(body.dockerfile, body.context);
        return create({
          kind: 'image', name: imageName, url: upstream, body, created: 202, idOf: (d) => d.image_id,
          // Types first: a field that isn't what it should be proves nothing about whose image this is.
          odd: (data) => {
            if (data.source !== source) return `the answer says the image is built from ${data.source}, expected ${source}`;
            if (!IMAGE_STATES.includes(data.status)) return 'the answer has no valid image status';
            if (data.digest !== undefined && data.digest !== null && typeof data.digest !== 'string') return 'the answer has a malformed digest';
            const at = typeof data.created_at === 'string' && ISO_DATE.test(data.created_at) ? Date.parse(data.created_at) : NaN;
            if (Number.isNaN(at)) return 'the answer has no valid creation time';
            return at > Date.now() + CLOCK_SKEW_MS ? `the answer's creation time ${data.created_at} is in the future` : null;
          },
          existed: (data, sentAt) => {
            if (data.status !== 'building' || typeof data.digest === 'string') return `the image is already ${data.status}${typeof data.digest === 'string' ? ' with a digest' : ''}`;
            return Date.parse(data.created_at) >= sentAt - CLOCK_SKEW_MS ? null : `the image was created at ${data.created_at}`;
          },
        });
      }
      // The SDK repeats the request while a build runs and after an interrupted one. Never sent: answered by a read.
      if (digest !== imageBody || !ours) refuse('only one image build per run');
      const { status, text } = await readImage(ours.id);
      return { status: status === 200 ? 202 : status, text, answeredByRead: true };
    }
    if (at === 'POST /api/images/contexts') {
      canCreate();
      const body = json();
      onlyKeys(body, new Set(['sha256', 'size_bytes']), 'context');
      if (context) refuse('only one build context per run');
      context = { sha256: body.sha256, size: body.size_bytes, done: false };
      const r = await pass(upstream).catch((err) => { halt('unclear', `build context: ${causeOf(err)}`); throw err; });
      const data = dataOf(r.text);
      // It holds this run's random value, so Archil can't have it already.
      if (r.status === 200 && isObject(data) && data.present === true) { halt('refused', 'the build context already exists'); refuse('the build context already exists; not ours'); }
      const given = isObject(data) ? data.upload_headers ?? {} : null;
      const shaped = isObject(data) && data.present === false && typeof data.upload_url === 'string' && isObject(given) && Object.values(given).every((v) => typeof v === 'string');
      const dest = shaped && URL.canParse(data.upload_url) ? new URL(data.upload_url) : null;
      const control = new Set([new URL(target).host, new URL(target.replace('//control.', '//s3.')).host]);
      const testing = new URL(target).protocol === 'http:';
      if (r.status >= 300 || !dest || (!testing && (dest.protocol !== 'https:' || control.has(dest.host)))) {
        halt('unclear', `build context answered HTTP ${r.status} without a usable upload address`);
        refuse('no usable upload address for the build context');
      }
      const names = Object.keys(given).map((k) => (/^[\w-]+$/.test(k) ? k.toLowerCase() : '(unusable name)')).sort();
      journal.add({ op: 'context', sha256: context.sha256, size: context.size, host: dest.host, headers: names });
      const problem = uploadHeaderProblem(given, context.size);
      if (problem) { halt('unclear', problem); refuse(problem); }
      // content-length is left to fetch, which sets it from the body. The SDK gets no headers: the guard sends them.
      Object.assign(context, { url: data.upload_url, headers: Object.fromEntries(Object.entries(given).filter(([k]) => k.toLowerCase() !== 'content-length')) });
      return { status: r.status, text: JSON.stringify({ success: true, data: { present: false, upload_url: `${base}/upload`, upload_headers: {} } }) };
    }
    if (at === 'PUT /upload' && context?.url && !context.done) {
      canCreate();
      if (sha256(raw) !== context.sha256 || raw.length !== context.size) refuse('the upload is not the declared build context');
      if (fileInArchive(raw, 'archie-run')?.trim() !== imageNonce) refuse("the build context doesn't carry this run's random value");
      const { url: to, headers: given } = context;
      context.url = null; // once
      const r = await pass(to, { auth: false, headers: given }).catch((err) => { halt('unclear', `context upload: ${causeOf(err)}`); throw err; });
      // A storage error can quote the signature, so only its code is passed on.
      const said = r.status < 300 ? '' : `context upload answered HTTP ${r.status} ${/<Code>([A-Za-z]{1,64})<\/Code>/.exec(r.text)?.[1] ?? ''}`.trim();
      if (said) halt('unclear', said);
      else context.done = true;
      return { status: r.status, text: said };
    }
    if ((m = /^POST \/api\/disks\/(dsk-[A-Za-z0-9]+)\/exec$/.exec(at))) {
      canCreate();
      mine('disk', m[1]);
      if (!plan.profileDisks.includes(journal.nameOf('disk', m[1]))) refuse(`disk ${m[1]} is not a profile disk`);
      const body = json();
      onlyKeys(body, new Set(['command']), 'exec');
      const b64 = typeof body.command === 'string' ? /^printf %s '([A-Za-z0-9+/=]*)' \| base64 -d > /m.exec(body.command)?.[1] : undefined;
      const text = Buffer.from(b64 ?? '', 'base64');
      if (b64 === undefined || text.length > 1024) refuse('only the write of the small test profile may run on a disk');
      // It must have to start soon: built just now, it can't change the disk after startBy + RUN_LIMIT_S.
      const startBy = Number(/^if ! \[ "\$\(date \+%s\)" -le (\d{1,12}) \]/.exec(body.command)?.[1]);
      const ahead = startBy - Math.floor(Date.now() / 1000);
      if (!(ahead >= 0 && ahead <= START_WITHIN_S + 5)) refuse('a disk write must start within a few seconds');
      if (body.command !== fileWriteCommand('profile/index.md', text.toString('utf8'), { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600, startBy })) {
        refuse('only the write of the small test profile may run on a disk');
      }
      if (execsLeft <= 0) refuse(`only ${execLimit} profile write(s) in this run`);
      execsLeft -= 1; // used up before anything is sent, and never given back
      // Only what was checked, and no query: wait belongs on the status request.
      const r = await pass(`${target}${p}`, { body: JSON.stringify({ command: body.command }) });
      const id = dataOf(r.text)?.execId;
      if (r.status === 202 && typeof id === 'string') execs.add(id);
      return r;
    }
    if ((m = /^GET \/api\/exec\/([A-Za-z0-9_-]+)$/.exec(at))) {
      if (!execs.has(m[1])) refuse(`exec ${m[1]} was not started in this run`);
      return pass(upstream);
    }
    if ((m = /^POST \/api\/sandboxes\/([A-Za-z0-9-]+)\/(connections|start|stop|pause|resume)$/.exec(at))) {
      canWrite();
      if (m[2] !== 'stop') canCreate();
      mine('sandbox', m[1]);
      if (journal.nameOf('sandbox', m[1]) === plan.controlSandbox && ['start', 'pause', 'resume'].includes(m[2])) refuse(`control sandbox C is not ${m[2] === 'start' ? 'started' : `${m[2]}d`} again`);
      if (raw.length) {
        const body = json();
        onlyKeys(body, new Set(m[2] === 'start' ? ['mounts'] : []), m[2]);
        checkMounts(body.mounts, journal.nameOf('sandbox', m[1]));
        if (m[2] === 'start' && !body.mounts?.length) refuse('a start must list its mounts');
      } else if (m[2] === 'start') refuse('a start must list its mounts');
      let mounted;
      if (['start', 'resume', 'connections'].includes(m[2])) { mounted = await checkLive(m[1]); canCreate(); }
      if (m[2] === 'stop') { await readOwnedSandbox(m[1]); canWrite(); }
      const r = await pass(upstream);
      if (m[2] === 'connections' && r.status < 300) {
        // Looked at again before the token is handed over. A change after this moment is
        // missed here; the gate and the repro look again from the inside (mount-check.mjs).
        try {
          if (await checkLive(m[1]) !== mounted) refuse('its mounts changed');
        } catch (err) {
          halt('unclear', `sandbox ${m[1]} changed, or could not be checked, while its exec token was issued: ${err.message}`);
          throw err;
        }
        canCreate();
      }
      return r;
    }
    if ((m = /^(GET|PUT) \/api\/sandboxes\/([A-Za-z0-9-]+)\/network$/.exec(at))) {
      if (url.search) refuse(`query is not allowed on ${at}`);
      mine('sandbox', m[2]);
      if (journal.nameOf('sandbox', m[2]) === plan.controlSandbox) refuse('the network policy of control sandbox C stays as it was made');
      if (m[1] === 'GET') return pass(upstream);
      canWrite();
      canCreate();
      const body = json();
      const key = /^Bearer ([0-9a-f-]{36})$/.exec(body?.egress?.allow?.at?.(-1)?.transform?.headers?.authorization)?.[1];
      const allowed = key ? withOldTool(DEFAULT_NETWORK, key) : DEFAULT_NETWORK;
      if (!isDeepStrictEqual(body, JSON.parse(JSON.stringify(allowed)))) refuse("a sandbox's network policy may only become the production one, with or without the made-up tool");
      await readOwnedSandbox(m[2]);
      canWrite();
      return pass(upstream);
    }
    if ((m = /^DELETE \/api\/(disks|sandboxes)\/([A-Za-z0-9-]+)$/.exec(at))) {
      canWrite();
      const kind = m[1] === 'disks' ? 'disk' : 'sandbox';
      mine(kind, m[2]);
      if (kind === 'disk') refuse('disk storage is retained after rehearsals');
      refuse('rehearsals may stop recorded sandboxes, but cannot delete them');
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
      // A repeated build is answered by reading our image: nothing was sent to Archil, and the journal says so.
      if (req.method !== 'GET') journal.add({ op: 'call', method: req.method, path, status: r.status, ...(r.answeredByRead ? { answeredBy: 'read', sent: false } : {}) });
      reply(r.status, r.text, r.type ?? undefined);
    } catch (err) {
      const why = err instanceof Refuse ? err.message : `no answer from Archil: ${causeOf(err)}`;
      if (err instanceof Refuse) { refused.push(why); journal.add({ op: 'blocked', method: req.method, path, why }); }
      else journal.add({ op: 'error', method: req.method, path, why });
      // 403 for a refusal and for a lost write, so the SDK doesn't retry it; 502 (retried) only for reads.
      reply(err instanceof Refuse || req.method !== 'GET' ? 403 : 502, JSON.stringify({ success: false, error: `guard: ${why}`, code: 'archie_guard' }));
    }
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: base,
    /** Put this in the Dockerfile and the build context. */
    imageNonce,
    refused,
    halted: () => halted,
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
}

/** Every disk and sandbox in the account (and each sandbox's status), all pages, with GET requests only. */
export async function inventory({ target, apiKey }) {
  const all = async (kind) => {
    const items = [];
    const seen = new Set();
    let cursor = null;
    do {
      const q = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
      const res = await fetch(`${target}/api/${kind}?${q}`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(60_000) });
      if (res.status !== 200) throw new Error(`inventory: listing ${kind} answered HTTP ${res.status}`);
      const text = await res.text();
      const data = dataOf(text);
      const page = kind === 'disks' ? data : data?.sandboxes;
      if (!Array.isArray(page)) throw new Error(`inventory: unexpected answer listing ${kind}`);
      for (const x of page) {
        if (!isObject(x)) throw new Error(`inventory: a ${kind} entry that is not an object`);
        const id = kind === 'disks' ? x.id : x.sandbox_id;
        if (typeof id !== 'string' || typeof x.name !== 'string') throw new Error(`inventory: a ${kind} entry without id or name`);
        if (kind === 'sandboxes' && typeof x.status !== 'string') throw new Error('inventory: a sandbox without a status');
        items.push({ id, name: x.name, ...(kind === 'sandboxes' ? { status: x.status } : {}) });
      }
      cursor = parse(text).nextCursor ?? null;
      if (cursor !== null && typeof cursor !== 'string') throw new Error(`inventory: listing ${kind} gave a malformed cursor`);
      if (cursor && seen.has(cursor)) throw new Error(`inventory: listing ${kind} repeats a page`);
      seen.add(cursor);
    } while (cursor);
    return items;
  };
  return { at: new Date().toISOString(), disks: await all('disks'), sandboxes: await all('sandboxes') };
}
