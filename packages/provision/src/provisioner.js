// Provisioning for one deployment: per-user home + profile disks, one disk per bot, and one sandbox per user
// that mounts them and runs `archie-cc-run` for each bot.
//
// Ownership guards (the plan's "Spindle's ownership guards"):
//   - Every disk and sandbox we create is recorded in the store as soon as Archil returns its id.
//   - We only stop, remount or delete resources whose ids we recorded; nothing is ever picked by listing.
//   - Every recorded id an operation involves is checked against Archil before its first change: a disk must
//     carry the name we gave it for that role and owner, a sandbox our name and labels. That covers disks about
//     to be mounted as well as deleted. A mismatch throws OwnershipError with nothing stopped, started or deleted.
//   - After a create, start or resume, the sandbox must really be running with exactly the expected mounts
//     before we report success or go on to delete a disk.
//   - The home disk (the user's Claude login) is only ever mounted by that user's sandbox, at GUEST.home:
//     mountsFor() is the one place that puts it in a mount list, and this package has no other way to mount
//     a disk. Deleting a user deletes the home disk by id without reading it.
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { packFiles, STEPS } from '@archie/core';
import { createLocalLocks, saidNo, sending } from './locks.js';
import { runClock, CAP_MS } from './clock.js';
import { CHANNEL_ROOT, GUEST, RUN_USER, namesFor, assertId } from './names.js';
import { mountArgv, mountInput, networkWithTools, opensOnly, readMounts, toolsPath, unmountArgv } from './connections.js';
import { NO_TOOLS, toolsNote } from './tool-trouble.js';
import { IMAGES_WITHOUT_CHANNELS, IMAGES_WITHOUT_CONTEXT, IMAGES_WITHOUT_FILES, IMAGES_WITHOUT_NO_WEB, IMAGES_WITHOUT_RELAY } from './image.js';
import { copiesInstructions, GUEST_ASKS_CAP_MS, GUEST_MAX_MS, GUEST_TOOLS_MAX_MS, guestArgv, guestInput, readGuest, renewArgv, staysQuiet, usedOf } from './guest.js';
import { memoryArgv, memoryInput, readMemory } from './memory-files.js';
import { attachArgv, eraseArgv, foldersNote, readAttached, readErased } from './shared-folders.js';
import { keepingFirst, readUndo, undoArgv } from './undo-files.js';
import { CHECK_ARGV, LOGIN_ARGV, KEY_PLACEHOLDER, networkWithKey, readCheck } from './claude-login.js';

export class OwnershipError extends Error {}
/** No room for another machine now. Nothing was started; try again later. byArchil: Archil said so, not our own limit. */
export class MachineLimitError extends Error {
  constructor(message, { byArchil = false, cause } = {}) { super(message, { cause }); this.byArchil = byArchil; }
}
/** clearTools did all it could, and what Archil or the sandbox says afterwards doesn't show that the tools' keys are gone. */
export class ToolsNotGoneError extends Error {}
const UNHEARD_MS = 60 * 60_000;
const noRoomAtArchil = (err) => err?.status === 429 || (err?.status === 503 && ['no_capacity', 'runtime_retryable'].includes(err.code));

/** Egress for a user's sandbox: Claude Code's API and sign-in hosts only. Connector hosts come with step 8. */
export const DEFAULT_NETWORK = Object.freeze({
  egress: {
    default: 'deny',
    allow: ['api.anthropic.com', 'console.anthropic.com', 'platform.claude.com', 'claude.ai', '*.claude.ai'],
    // Let in-flight model calls finish before a pause snapshot.
    drain_on_pause: ['api.anthropic.com'],
  },
});

export const DEFAULT_SANDBOX = Object.freeze({
  vcpuCount: 2,
  memSizeMiB: 4096,
  // Pause after 5 minutes with no attached process: the "grace period" before a user's sandbox sleeps.
  idleTtlSeconds: 300,
});

const RESULT_GRACE_S = 60;
/** Looking at a bot's memory is over in a moment; this is for a disk that hangs. */
const MEMORY_MAX_S = 60;
/** Sandbox states with no processes: it can be started or deleted. */
const DOWN = new Set(['stopped', 'failed', 'exited']);
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/; // as in runtime-cc

/**
 * A run couldn't be confirmed over: its processes may still be alive in the sandbox. Until a later call confirms
 * it, that bot can't run again and nothing may pause, remount or delete for this user.
 * `started`: it is about the work that was asked for, not about an earlier run in its way.
 */
export class UnresolvedRunError extends Error { started = false; }

/** A Claude login or key may only be used in a sandbox made from the image that passed the gate. This one wasn't. */
export class ImageNotApprovedError extends Error {}

/** Nothing was sent to the sandbox: the lock or the caller's claim was gone just before. `cause` says which. */
class NotStarted extends Error {}

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** Resolves or rejects like `promise`, or rejects after `ms`. */
function within(ms, promise) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
const STDERR_KEEP = 4096;

/**
 * @param {object} o
 * @param {object} o.api          ArchilApi (src/archil.js) or the fake
 * @param {object} o.store        Store (src/store.js)
 * @param {string} o.imageId      sandbox image built from sandbox/Dockerfile (see src/image.js)
 * @param {ReturnType<typeof namesFor>} [o.names]
 * @param {object} [o.sandbox]    sizes and idle TTL, merged over DEFAULT_SANDBOX
 * @param {object|null} [o.network]  egress policy; null leaves Archil's default (the managed list on Free)
 * @param {string} [o.runnerBin]
 * @param {Record<string,string>} [o.labels]  extra sandbox labels (e.g. a repro run id)
 * @param {string} [o.groupBin]   sandbox/run-group in the image
 * @param {{ waitMs?: number, retryMs?: number, callMs?: number }} [o.settle]  how long runBot tries to confirm that a
 *   run is over before reporting it unresolved: attempts of at most callMs, retryMs apart, for waitMs
 * @param {(userId: string) => Promise<string|null>} [o.claudeKey]  the user's own Anthropic API key, if they use one
 *   instead of a Claude plan. It goes only into the sandbox's egress policy; inside there is a placeholder.
 *   Called with { forPolicy: true } for that policy, and without it before Claude is used: while the removal of a key
 *   isn't confirmed, the first gives null and the second throws.
 * @param {{ forSandbox: Function, settled: Function, pending: Function }|null} [o.tools]  the outside tools a person connected
 *   (createConnections in @archie/connectors). Their keys, too, go only into the egress policy.
 * @param {string|null} [o.approvedImageId]  the image that passed the gate. openLogin, checkClaude and adding a key
 *   refuse any sandbox not made from it. null: all of them.
 * @param {Pick<ReturnType<typeof import('./room.js').createPgRoom>, 'take' | 'creating'>} [o.room]
 *   createPgRoom(db, { max }): how many machines may run at once. Without it there is no limit.
 * @param {ReturnType<typeof createLocalLocks>} [o.locks]  createPgLocks(db) when more than one process works on these users
 */
export function createProvisioner({
  api, store, imageId, names = namesFor(), sandbox = {}, network = DEFAULT_NETWORK, runnerBin = 'archie-cc-run',
  groupBin = '/opt/archie/bin/run-group', labels = {}, settle = {}, claudeKey = async () => null, tools = null, approvedImageId = null,
  locks = createLocalLocks(), room = { take: async () => true, creating: async () => async () => {} },
  onUse = async () => {}, log = () => {}, // told what every guestReply used: { userId, botId, id, usedFor, usage }
}) {
  if (!api || !store) throw new TypeError('api and store are required');
  if (!imageId) throw new TypeError('imageId is required (build it with buildSandboxImage)');
  const shape = { ...DEFAULT_SANDBOX, ...sandbox };
  const { waitMs, retryMs, callMs } = { waitMs: 60_000, retryMs: 5000, callMs: 20_000, ...settle };
  const waking = new Map();
  const cleared = new Set(); // sandboxes shown to be without what direct tools left (takeOut)

  async function loadUser(userId) {
    assertId('user', userId);
    const user = await store.getUser(userId);
    if (!user) throw new Error(`user ${userId} not found`);
    return user;
  }
  function refuseDeletion(user) {
    if (user.deletingAt) throw Object.assign(new Error('The account is being deleted'), { code: 'account_deleting' });
  }

  async function loadBot(userId, botId) {
    assertId('bot', botId);
    const bot = await store.getBot(botId);
    if (!bot || bot.userId !== userId) throw new Error(`bot ${botId} not found for user ${userId}`);
    return bot;
  }

  /** The only place a home disk is put into a mount list. */
  function mountsFor(user, bots) {
    if (!user.homeDiskId || !user.profileDiskId) throw new Error(`user ${user.id} has no home or profile disk yet`);
    return [
      { diskId: user.homeDiskId, path: GUEST.home },
      // Read-only: bots read the profile; only seedProfile and writeProfile (trusted code, outside the sandbox) write it.
      { diskId: user.profileDiskId, path: GUEST.user, readOnly: true },
      ...(user.sharedDiskId ? [{ diskId: user.sharedDiskId, path: GUEST.shared }] : []),
      ...bots.map((b) => ({ diskId: b.diskId, path: names.botPath(b.id) })),
    ];
  }

  /**
   * Check every disk recorded for a user against the name it must have. Throws before anything is changed.
   * @param {{ allowMissing?: boolean, missingBot?: string }} [o]  allowMissing: deletion may find disks already
   *   gone; missingBot: only this bot's disk may be gone (it is being removed)
   */
  async function checkDisks(user, bots, { allowMissing = false, missingBot } = {}) {
    const want = [
      user.homeDiskId && { id: user.homeDiskId, name: names.homeDisk(user.id) },
      user.profileDiskId && { id: user.profileDiskId, name: names.profileDisk(user.id) },
      user.sharedDiskId && { id: user.sharedDiskId, name: names.sharedDisk(user.id) },
      ...bots.map((b) => ({ id: b.diskId, name: names.botDisk(b.id), mayBeMissing: b.id === missingBot })),
    ].filter(Boolean);
    for (const w of want) {
      const d = await api.getDisk(w.id);
      if (d && d.name !== w.name) throw new OwnershipError(`disk ${w.id} is named ${d.name}, expected ${w.name}; nothing changed`);
      if (!d && !allowMissing && !w.mayBeMissing) throw new Error(`recorded disk ${w.id} (${w.name}) no longer exists in Archil`);
    }
  }

  function sameMounts(a, b) {
    const key = (list) => list.map((m) => `${m.path} ${m.diskId} ${m.readOnly ? 'ro' : 'rw'}`).sort().join('\n');
    return key(a) === key(b);
  }
  function assertMounts(s, mounts) {
    if (!sameMounts(s.mounts, mounts)) {
      throw new Error(`sandbox ${s.id} doesn't have the expected mounts; call addBot or provisionUser again to remount`);
    }
    return s;
  }
  /** The sandbox must be running with exactly these mounts. */
  function assertUp(s, mounts) {
    if (s?.status !== 'running') throw new Error(`sandbox ${s?.id} is ${s?.status}, expected running`);
    return assertMounts(s, mounts);
  }

  function needApproved(sandboxImageId) {
    if (!approvedImageId || sandboxImageId !== approvedImageId) throw new ImageNotApprovedError("this sandbox's image hasn't passed the gate");
  }
  // The tools' keys that runs may come across, if a tool repeats the one it was sent: taken out of all a run gives us,
  // so not in a chat, the database or a log. A bot can still see its own tool's key then, and write it on its disk.
  const hidden = new Map(); // user id -> the last few
  const hide = (userId, key) => key.length >= 8 && hidden.set(userId, [key, ...(hidden.get(userId) ?? []).filter((k) => k !== key)].slice(0, 50));
  function withoutKeys(userId, v) {
    if (typeof v === 'string') return (hidden.get(userId) ?? []).reduce((s, k) => s.replaceAll(k, '[key]'), v);
    if (Array.isArray(v)) return v.map((x) => withoutKeys(userId, x));
    return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withoutKeys(userId, x)])) : v;
  }

  /**
   * The egress policy for this user in a sandbox made from that image: the only place one is put together, because
   * Archil replaces all of it at once. key: instead of the one they use now.
   */
  async function policyOf(userId, sandboxImageId, key) {
    key ??= await claudeKey(userId, { forPolicy: true });
    if (key) needApproved(sandboxImageId);
    const connected = await tools?.forSandbox(userId) ?? { rules: [], bots: {}, failed: {}, idle: [], gone: [], taken: [], any: false };
    for (const { headers } of connected.rules) if (headers) hide(userId, headers.authorization.replace(/^Bearer /, ''));
    // No one's keys in a sandbox that hasn't passed the gate.
    if (!approvedImageId || sandboxImageId !== approvedImageId) Object.assign(connected, { rules: [], bots: {} });
    else if (connected.relay && IMAGES_WITHOUT_RELAY.includes(sandboxImageId)) {
      for (const [id, list] of Object.entries(connected.bots)) (connected.failed[id] ??= []).push(...list.map((x) => ({ name: x.name, why: 'off' })));
      Object.assign(connected, { rules: [], bots: {} });
    }
    return { policy: networkWithTools(networkWithKey(network, key), connected.rules), connected };
  }
  const networkOf = async (...args) => (await policyOf(...args)).policy;

  /**
   * Bring the person's tools in their running sandbox up to date: addresses and keys (renewed if they'd expire during
   * a run), then the mounts. Looked up inside act(), so that the last change to go in is also the newest.
   * grant: for tools at the relay, (connectionId) => this run's grant for it, or null. A tool without one isn't mounted.
   * @returns {Promise<{ dir: string|null, note: string, asks: boolean }|null>}  null: they can have none. dir: null if they have none. note: what the bot is told of those it can't use (tool-trouble.js). asks: each call waits for the person
   */
  const syncTools = (user, s, lease, { botId = null, claim, grant, othersRead, noTools } = {}) => (tools ? lease.act((send) => putTools(user, s, send, botId, grant, othersRead, noTools), { claim }) : null);
  async function putTools(user, s, send, botId = null, grant = null, othersRead = true, noTools = false) {
    const { policy, connected } = await policyOf(user.id, user.sandboxImageId);
    if (noTools) {
      // Without the relay the way out itself adds their keys, whatever is mounted: then there is no run without tools.
      if (connected.any && !connected.relay) throw new Error('a run without tools needs the relay');
      connected.bots = { ...connected.bots, [botId]: [] }; // the others' stay: another bot of theirs may be using its own right now
      Object.assign(connected, { failed: {}, idle: [] });
    }
    const logged = IMAGES_WITHOUT_CHANNELS.includes(user.sandboxImageId); // a run in a channel can read the logs of the others there
    if (!connected.any) return connected.may ? { dir: null, note: noTools ? NO_TOOLS : toolsNote([], { othersRead, logged, could: connected.could?.[botId] }), asks: false } : null;
    await send(() => api.updateNetwork(s.id, policy ?? {}));
    const own = {}; // tool -> this run's grant
    const refused = [];
    if (connected.relay && connected.bots[botId]) {
      for (const { name, connectionId } of connected.bots[botId]) {
        const token = await grant?.(connectionId) ?? null;
        if (token) { hide(user.id, token); own[name] = token; } else refused.push(name);
      }
      connected.bots[botId] = connected.bots[botId].filter(({ name }) => own[name]);
    }
    const down = await send(async () => {
      const proc = await api.run(s.id, mountArgv(connected.bots, botId, { grants: !!(connected.relay && botId) }), { user: 'root', cwd: '/', timeoutSeconds: 60,
        ...(connected.relay && botId ? { input: mountInput(own) } : {}) });
      let text = '';
      const dec = new TextDecoder();
      for await (const { stream, data } of proc.output) if (stream !== 'stderr') text += dec.decode(data, { stream: true });
      return readMounts(text, (await proc.wait()).exitCode);
    });
    await tools.settled(user.id, connected);
    // A sign-in that turned out to be over while it was mounted is written down by now.
    const now = down.length && connected.relay ? (await tools.forSandbox(user.id)).failed[botId] ?? [] : [];
    const trouble = [...[...down, ...refused].map((name) => now.find((x) => x.name === name) ?? { name, why: 'no_answer' }), ...(connected.failed[botId] ?? [])];
    const idle = (connected.idle ?? []).filter((x) => !x.bots.includes(botId));
    return { dir: botId && toolsPath(botId), note: noTools ? NO_TOOLS : connected.may ? toolsNote(trouble, { othersRead, logged, idle, could: connected.could?.[botId] }) : '', asks: !!connected.relay && !IMAGES_WITHOUT_RELAY.includes(user.sandboxImageId) };
  }
  /** For an answer to somebody else that may use a tool at the relay: the relay's address and a grant, and the way there open. Null: this bot has none it may use now. Nothing is mounted. */
  async function guestTool(user, s, send, botId, mint) {
    const { policy, connected } = await policyOf(user.id, user.sandboxImageId);
    if (!connected.relay) return null;
    for (const { url, connectionId } of connected.bots[botId] ?? []) {
      const token = await mint(connectionId);
      if (!token) continue;
      await send(() => api.updateNetwork(s.id, policy ?? {}));
      return { url, token };
    }
    return null;
  }
  /** A run at the relay is over: its mounts go. Its grants are dead already, and the next run takes away what is left, so a failure here changes nothing. */
  const takeTools = (s, lease, botId, claim) => lease.act((send) => send(async () => {
    const proc = await api.run(s.id, unmountArgv(botId), { user: 'root', cwd: '/', timeoutSeconds: 60 });
    for await (const part of proc.output) void part; // nothing to read
    await proc.wait();
  }), { claim }).catch(() => {});
  /** What a program in the sandbox printed, and how it ended. */
  async function printed(s, argv, opts) {
    const proc = await api.run(s.id, argv, { user: 'root', cwd: '/', timeoutSeconds: 60, ...opts });
    let stdout = '';
    const dec = new TextDecoder();
    for await (const { stream, data } of proc.output) if (stream !== 'stderr' && stdout.length < 1e5) stdout += dec.decode(data, { stream: true });
    return { stdout, exitCode: (await proc.wait()).exitCode };
  }
  /**
   * The folders this bot may use, attached for the run about to start (shared-folders.js), and what the run is told of them. Read inside
   * act(), after its earlier runs are over. Also for a bot with none: one it was taken out of may still be attached.
   */
  const attachFolders = async (user, s, lease, botId, claim) => {
    if (!user.sharedDiskId) return { note: '', same: async () => {} };
    let want;
    const note = await lease.act((send) => send(async () => {
      want = await store.listBotFolders(botId);
      return foldersNote(want, readAttached(await printed(s, attachArgv(names.botPath(botId), GUEST.shared, want))));
    }), { claim });
    // Asked right before the start: the owner may have taken the bot out of one meanwhile. It doesn't start then, and the next try attaches what holds by then.
    // With none attached there is nothing to take away, and nothing to ask.
    const same = async () => {
      if (!want.length) return;
      if (!isDeepStrictEqual(await store.listBotFolders(botId), want)) throw new UnresolvedRunError(`the shared folders of bot ${botId} changed while its run was being prepared`);
    };
    return { note, same };
  };
  /** fn(used), and however that ends: this run's grants, then its mounts (used.s: the sandbox they were made in). */
  async function endingGrants(lease, botId, { grants, claim }, fn) {
    const used = { s: null };
    try { return await fn(used); } finally {
      await grants?.revoke().catch(() => {}); // the relay asks for a running run under this claim every time, so they end with it even so
      if (used.s) await takeTools(used.s, lease, botId, claim);
    }
  }

  // Every change to the sandbox or a disk goes through `send`, from the lease's act() (see locks.js).
  async function stop(s, send) {
    if (DOWN.has(s.status)) return;
    const after = await send(() => api.stopSandbox(s.id));
    if (!DOWN.has(after?.status)) throw new Error(`sandbox ${s.id} is ${after?.status} after a stop`);
  }

  /** Only looks. Throws, so not certain, if Archil doesn't answer or the machine isn't the one we made for them. */
  async function isDown(userId, sentMs) {
    const user = await loadUser(userId);
    const off = (s) => s.status === 'paused' || DOWN.has(s.status);
    // One may have been made without us hearing of it. After an hour it would be in Archil's list. Only looked at, to count it.
    if (sentMs !== null) {
      if (sentMs < UNHEARD_MS) return false;
      if (!(await within(callMs, api.listSandboxesByLabels({ ...labels, ...names.sandboxLabels(userId) }))).every(off)) return false;
    }
    if (!user.sandboxId) return true;
    const s = await within(callMs, ownedSandbox(user));
    return !s || off(s);
  }
  /** Before the first change of anything that starts a machine. */
  async function needRoom(userId) {
    if (!await room.take(userId, isDown)) throw new MachineLimitError('as many machines are running as may');
  }
  /** Every request that starts a machine. */
  async function starting(send, call) {
    try { return await send(call); } catch (err) {
      if (noRoomAtArchil(err)) throw new MachineLimitError('Archil has no room for another machine', { byArchil: true, cause: err });
      throw err;
    }
  }

  /** Cold-start with these mounts. Callers have already run checkDisks and needRoom. */
  async function restart(s, mounts, send) {
    await stop(s, send);
    return assertUp(await starting(send, () => api.startSandbox(s.id, { mounts })), mounts);
  }

  async function createDisk(name, record, send) {
    const d = await send(() => api.createDisk({
      name,
      rootAttrs: { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o700 },
    }));
    await send.record(() => record(d.id));
    return d.id;
  }

  /** Delete a recorded disk after checking it is the one we created. 'missing' if it was already gone. */
  async function deleteOwnedDisk(id, name, send) {
    const d = await api.getDisk(id);
    if (!d) return 'missing';
    if (d.name !== name) throw new OwnershipError(`disk ${id} is named ${d.name}, expected ${name}; not deleting`);
    return (await send(() => api.deleteDisk(id))) ? 'deleted' : 'missing';
  }

  async function ownedSandbox(user) {
    if (!user.sandboxId) return null;
    return assertOwned(await api.getSandbox(user.sandboxId), user);
  }
  function assertOwned(s, user) {
    if (!s) return null;
    const want = names.sandboxLabels(user.id);
    if (s.name !== names.sandbox(user.id) || Object.entries(want).some(([k, v]) => s.labels[k] !== v)) {
      throw new OwnershipError(`sandbox ${s.id} doesn't carry ${names.sandbox(user.id)} and its labels; not touching it`);
    }
    return s;
  }

  async function wake(user, lease, claim) {
    const look = async () => {
      const s = await ownedSandbox(user);
      if (!s) throw new Error(`user ${user.id} has no sandbox`);
      const bots = await store.listBotDisks(user.id);
      return { s, bots, mounts: mountsFor(user, bots) };
    };
    const { s, mounts } = await look();
    const stale = async () => !!await tools?.pending(user.id);
    // Before the relay takes over nothing uses a sandbox until it is shown to be without old tools, also if the clean-up hasn't come to it yet.
    const uncleared = (id) => !!tools?.clearing && !cleared.has(id);
    if (s.status === 'running' && !uncleared(s.id) && !await stale()) return assertUp(s, mounts);
    // Looked at again inside: a run in another process may have woken it while this one waited its turn.
    return lease.act(async (send) => {
      const now = await look();
      const up = await wakeFrom(user, now, send, uncleared(now.s.id) || await stale());
      if (uncleared(up.id)) await takeOut(user, up, send);
      // Until none is left: another may be taken away meanwhile. Still recorded if this fails, so nothing gets to use the sandbox.
      while (await stale()) await putTools(user, up, send);
      return up;
    }, { claim });
  }
  /**
   * Take what direct tools left out of a running sandbox: their rules (and the keys in those), mounts, and the programs behind those.
   * Rejects unless Archil's answer and the sandbox show that it is gone. It takes no key back that a tool or a bot copied elsewhere.
   */
  async function takeOut(user, s, send) {
    // In a sandbox from another image no Claude key belongs either; it gets one when it is replaced.
    const { policy, connected } = await policyOf(user.id, user.sandboxImageId, approvedImageId && user.sandboxImageId === approvedImageId ? undefined : '');
    if (!connected.relay) throw new Error('tools still work with keys in the sandbox; nothing changed');
    await send(() => api.updateNetwork(s.id, policy));
    if (!opensOnly(policy, await api.getNetwork(s.id))) throw new ToolsNotGoneError("Archil's answer doesn't show that the tools' rules are gone");
    // Told to keep none, mount-tools fails if a mount or a program of one is still there.
    const { exitCode } = await send(async () => {
      const proc = await api.run(s.id, mountArgv({}, null), { user: 'root', cwd: '/', timeoutSeconds: 60 });
      for await (const part of proc.output) void part;
      return proc.wait();
    });
    if (exitCode !== 0) throw new ToolsNotGoneError(`the sandbox doesn't show that the tools' mounts are gone (exit ${exitCode})`);
    await tools.settled(user.id, connected);
    cleared.add(s.id);
  }
  /** fresh: without its saved processes, which would come back with the network rules of before. */
  async function wakeFrom(user, { s, bots, mounts }, send, fresh) {
    if (s.status === 'running') return assertUp(s, mounts);
    if (s.status === 'paused') {
      // Checked before resuming, because that brings its saved processes back to life on these mounts.
      assertMounts(s, mounts);
      await checkDisks(user, bots);
      await needRoom(user.id);
      if (fresh) return restart(s, mounts, send);
      return assertUp(await starting(send, () => api.resumeSandbox(s.id)), mounts);
    }
    if (DOWN.has(s.status)) {
      await checkDisks(user, bots);
      await needRoom(user.id);
      return restart(s, mounts, send);
    }
    throw new Error(`sandbox ${s.id} is ${s.status}; try again shortly`);
  }
  /**
   * Concurrent runs of one user share a single wake-up. It goes on for as long as one of them still has its claim (one
   * without a claim always does), which is looked at before each change.
   */
  async function wakeOnce(user, lease, claim = async () => {}) {
    for (;;) {
      let w = waking.get(user.id);
      if (!w) {
        w = { claims: new Set(), gaveUp: null };
        const { claims } = w;
        w.done = wake(user, lease, async () => {
          for (const c of claims) {
            try { await c(); return; } catch (err) { claims.delete(c); w.gaveUp = err; }
          }
          throw w.gaveUp;
        }).finally(() => waking.delete(user.id));
        waking.set(user.id, w);
      }
      w.claims.add(claim);
      try { return await w.done; } catch (err) {
        if (err !== w.gaveUp) throw err;
        await claim(); // the others had lost theirs; if ours is good, we wake it ourselves
      }
    }
  }

  /** One attempt to end a run in a running sandbox. True only when the sandbox confirms nothing of it is left. */
  async function endRun(sandboxId, handle) {
    const p = await within(callMs, api.run(sandboxId, [groupBin, 'end', handle], { user: 'root', cwd: '/', timeoutSeconds: 15 }));
    const { exitCode } = await within(callMs, (async () => {
      for await (const chunk of p.output) void chunk;
      return p.wait();
    })());
    return exitCode === 0;
  }

  /** True once the run is confirmed over: its cgroup is empty, or the sandbox is down or gone. False after waitMs. */
  async function confirmEnded(sandboxId, handle) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        if (await endRun(sandboxId, handle)) return true;
      } catch { /* unreachable, or not running: look at its state */ }
      try {
        const s = await within(callMs, api.getSandbox(sandboxId));
        if (!s || DOWN.has(s.status)) return true;
      } catch { /* still unreachable */ }
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await wait(Math.min(retryMs, left));
    }
  }

  /**
   * Try once more to confirm earlier launches still on record (one bot's, or all of the user's), including ones
   * from before this process started. Throws UnresolvedRunError if any still can't be. Evidence counts only from
   * the sandbox the run was launched in. A paused one is resumed for it, since pausing keeps processes.
   * runId: only the launches of that run, and then one that is still someone's work isn't over either.
   */
  async function settleEarlier(user, lease, { botId = null, runId = null, claim } = {}) {
    if (lease.leftover) {
      // An earlier holder sent a change and never heard back. Its time is up; what matters is where it left the sandbox.
      const s = await ownedSandbox(user);
      if (s && !DOWN.has(s.status) && s.status !== 'running' && s.status !== 'paused') throw new UnresolvedRunError(`sandbox ${s.id} is still ${s.status} from an earlier change; nothing changed`);
      await lease.reconciled();
    }
    for (const run of await store.listLaunches(user.id)) {
      if (runId && run.runId !== runId) continue;
      // A sign-in or check (no bot) holds up every bot.
      if (botId && run.botId && run.botId !== botId) continue;
      // Someone's work in progress, here or in another process.
      if (await locks.isLive(user.id, run.leaseId)) {
        if (runId) throw new UnresolvedRunError(`run ${runId} still belongs to a live process`);
        continue;
      }
      let over;
      let cause;
      let gone; // the caller's claim: that says nothing about the run, so it is passed on as it is
      const mine = claim && (async () => { try { await claim(); } catch (err) { gone = err; throw err; } });
      try {
        let s = assertOwned(await api.getSandbox(run.sandboxId), user);
        if (s?.status === 'paused' && s.id === user.sandboxId) s = await wakeOnce(user, lease, mine);
        await mine?.();
        over = !s || DOWN.has(s.status) || await endRun(s.id, run.handle);
        if (over) await store.removeLaunch(run.handle);
      } catch (err) {
        if (err === gone || err instanceof OwnershipError || err instanceof MachineLimitError) throw err;
        over = false;
        cause = err;
      }
      if (!over) throw new UnresolvedRunError(`an earlier run (${run.runId}) ${run.botId ? `of bot ${run.botId} ` : ''}may still be running in sandbox ${run.sandboxId}; nothing changed`, { cause });
    }
  }
  /** An operation that must not overlap a run: waits for runs, and refuses while one is unresolved. */
  const exclusive = (userId, fn, { deleting = false, claim } = {}) => locks.change(userId, async (lease) => {
    const user = await loadUser(userId);
    if (!deleting) refuseDeletion(user);
    await claim?.();
    await settleEarlier(user, lease, { claim });
    return fn(lease);
  });
  /**
   * Start something in the sandbox, only if the lease (and the caller's claim) is certainly still ours right before. It must
   * be on record as a launch by then: whoever takes over later ends it, even if the start arrives after that.
   * `ready` is asked last, with nothing to wait for between its answer and the request. The lease is kept up by then, and `signal` says if not.
   * Rejects when the lease or claim is lost meanwhile: what was started must then be ended.
   */
  async function whileHeld(lease, start, { claim, ready, signal = lease.signal } = {}) {
    try { await lease.hold(); await claim?.(); await ready?.(); signal.throwIfAborted(); } catch (err) { throw new NotStarted('not started', { cause: err }); }
    let lost;
    const ended = new Promise((_, reject) => { lost = () => reject(signal.reason); signal.addEventListener('abort', lost, { once: true }); });
    const check = async () => { signal.throwIfAborted(); await lease.hold(); await claim?.(); await ready?.(); signal.throwIfAborted(); };
    return Promise.race([sending.run({ check }, start), ended]).finally(() => signal.removeEventListener('abort', lost));
  }

  /**
   * Run something that isn't a bot's run (a sign-in or check) under the user's exclusive lock. On record before it starts;
   * afterwards it is confirmed over, or the sandbox is stopped. If neither works it stays on record, and no bot runs
   * and nothing changes for this user until a later call settles it.
   */
  async function alone(userId, lease, s, runId, fn, claim) {
    const handle = randomUUID();
    await store.addLaunch({ handle, userId, botId: null, sandboxId: s.id, runId, leaseId: lease.id });
    let out;
    let failure = null;
    try { out = await whileHeld(lease, () => fn(handle), { claim }); } catch (err) { failure = err; }
    if (failure instanceof NotStarted) {
      await store.removeLaunch(handle);
      throw failure.cause;
    }
    const over = await confirmEnded(s.id, handle)
      // Without the lease, others may be using the sandbox: not ours to stop any more.
      || !lease.signal.aborted && await within(callMs, api.getSandbox(s.id)).then((now) => now && lease.act((send) => stop(now, send))).then(() => true, () => false);
    if (!over) throw Object.assign(new UnresolvedRunError(`the ${runId} in sandbox ${s.id} could not be confirmed over`, { cause: failure }), { started: true });
    await store.removeLaunch(handle);
    if (failure) throw failure;
    return out;
  }

  /** One of our small programs on a bot's disk, in its owner's sandbox, which this wakes: { stdout, exitCode }. The bot may be running. argv(folder): its command; what: its name on record. */
  async function onItsDisk(userId, botId, lease, what, argv, input, claim) {
    await claim?.();
    const user = await loadUser(userId);
    refuseDeletion(user);
    const bot = await loadBot(userId, botId);
    if (bot.deleted || !bot.diskId) throw new Error(`bot ${botId} has no disk to look at`);
    await settleEarlier(user, lease, { botId, claim });
    const s = await wakeOnce(user, lease, claim);
    const handle = randomUUID();
    await store.addLaunch({ handle, userId, botId, sandboxId: s.id, runId: what, leaseId: lease.id });
    let stdout = '';
    let exitCode = null;
    let failure = null;
    try {
      await whileHeld(lease, async () => {
        const proc = await api.run(s.id, [groupBin, 'start', handle, ...argv(names.botPath(botId))], { user: 'root', cwd: '/', timeoutSeconds: MEMORY_MAX_S, ...(input && { input }) });
        const dec = new TextDecoder();
        for await (const { stream, data } of proc.output) if (stream === 'stdout' && stdout.length < 8e6) stdout += dec.decode(data, { stream: true });
        ({ exitCode } = await proc.wait());
      }, { claim, signal: AbortSignal.any([lease.signal, AbortSignal.timeout(MEMORY_MAX_S * 1000)]) });
    } catch (err) {
      if (err instanceof NotStarted) {
        await store.removeLaunch(handle);
        throw err.cause;
      }
      failure = err;
    }
    // Not confirmed over: it stays on record, and is ended before anything else of this bot starts.
    if (await confirmEnded(s.id, handle)) await store.removeLaunch(handle).catch(() => {});
    if (failure) throw failure;
    return { stdout, exitCode };
  }

  /** One request to Claude with no tools, in a sandbox that is up. */
  async function ask(userId, lease, s, ownKey, claim) {
    let stdout = '';
    let exitCode;
    await alone(userId, lease, s, 'check', async (handle) => {
      const proc = await api.run(s.id, [groupBin, 'start', handle, RUN_USER.name, 'env', ...(ownKey ? [`ANTHROPIC_API_KEY=${KEY_PLACEHOLDER}`] : []), ...CHECK_ARGV],
        { user: 'root', cwd: '/', timeoutSeconds: 120 });
      const dec = new TextDecoder();
      for await (const { stream, data } of proc.output) if (stream === 'stdout' && stdout.length < 1e6) stdout += dec.decode(data, { stream: true });
      ({ exitCode } = await proc.wait());
    }, claim);
    return readCheck({ stdout, exitCode, ownKey });
  }

  /** What addBot does, and what botMemory does, under a lease somebody holds. */
  const mountBot = (userId, botId, lease, { agents, claim } = {}) => lease.act(async (send) => {
    await claim?.();
    const bot = await loadBot(userId, botId);
    if (bot.deleted) throw new Error(`bot ${botId} is deleted`);
    const user = await loadUser(userId);
    const s = await ownedSandbox(user);
    if (!s) throw new Error(`user ${userId} has no sandbox; call provisionUser first`);
    await checkDisks(user, await store.listBotDisks(userId));
    await needRoom(userId);
    const diskId = bot.diskId
      ?? await createDisk(names.botDisk(botId), (id) => store.updateBot(botId, { diskId: id }), send);
    if (agents !== undefined) await send(() => api.putFile(diskId, 'AGENTS.md', agents, { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 }));
    await restart(s, mountsFor(user, await store.listBotDisks(userId)), send);
    return { diskId, path: names.botPath(botId) };
  }, { claim });
  const inMemory = async (userId, botId, lease, forget, { claim, whole = false } = {}) => readMemory(await onItsDisk(userId, botId, lease, 'memory', memoryArgv, memoryInput(forget, { whole }), claim));

  return {
    names,
    mountsFor,
    imageId,
    /** New sandboxes may hold a Claude login or key. */
    approved: !!approvedImageId && approvedImageId === imageId,
    /** An approvedOnly run may be given event.context: it runs on the approved image and no other. */
    takesContext: !!approvedImageId && !IMAGES_WITHOUT_CONTEXT.includes(approvedImageId),
    /** And be kept from the bot's notes, files and profile (runBot's inChannel). */
    closesNotes: !!approvedImageId && !IMAGES_WITHOUT_CHANNELS.includes(approvedImageId),
    /** And be given files (runBot's files). */
    takesFiles: !!approvedImageId && !IMAGES_WITHOUT_FILES.includes(approvedImageId),
    /** And be kept from searching the web (bots.no_web). */
    closesWeb: !!approvedImageId && !IMAGES_WITHOUT_NO_WEB.includes(approvedImageId),

    /**
     * Create (or finish creating) the user's home and profile disks and sandbox. Safe to call again. A sandbox made
     * from another image is replaced; everything worth keeping is on the disks. claim: as for addBot.
     */
    provisionUser: (userId, { claim } = {}) => exclusive(userId, (lease) => lease.act(async (send) => {
      let user = await loadUser(userId);
      const bots = await store.listBotDisks(userId);
      let s = await ownedSandbox(user);
      await checkDisks(user, bots);
      const ready = s && user.sandboxImageId === imageId && ['running', 'paused'].includes(s.status)
        && user.homeDiskId && user.profileDiskId && sameMounts(s.mounts, mountsFor(user, bots));
      if (!ready) await needRoom(userId);
      if (!user.homeDiskId) {
        await createDisk(names.homeDisk(userId), (id) => store.updateUser(userId, { homeDiskId: id }), send);
      }
      if (!user.profileDiskId) {
        await createDisk(names.profileDisk(userId), (id) => store.updateUser(userId, { profileDiskId: id }), send);
      }
      user = await loadUser(userId);
      const mounts = mountsFor(user, bots);
      const policy = await networkOf(userId, s && user.sandboxImageId === imageId ? user.sandboxImageId : imageId);
      if (s && user.sandboxImageId !== imageId) {
        await stop(s, send);
        await send(() => api.deleteSandbox(s.id));
        await send.record(() => store.updateUser(userId, { sandboxId: null, sandboxImageId: null }));
        s = null;
      }
      if (!s) {
        const heard = await room.creating(userId);
        const make = () => api.createSandbox({
          name: names.sandbox(userId),
          imageId,
          vcpuCount: shape.vcpuCount,
          memSizeMiB: shape.memSizeMiB,
          idleTtlSeconds: shape.idleTtlSeconds,
          ...(shape.maxTtlSeconds ? { maxTtlSeconds: shape.maxTtlSeconds } : {}),
          onTimeout: 'pause',
          mounts,
          labels: { ...labels, ...names.sandboxLabels(userId) },
          ...(policy ? { network: policy } : {}),
        });
        let asked = false;
        s = await starting(send, async () => {
          asked = true;
          try { return await make(); } catch (err) {
            if (saidNo(err?.status, err?.code) && !sending.getStore()?.unclear) await heard();
            throw err;
          }
        }).catch(async (err) => { if (!asked) await heard(); throw err; }); // stopped before anything was sent: no machine to wait for
        // Recorded before its state is checked, so a failed one can be retried or deleted.
        await send.record(() => store.updateUser(userId, { sandboxId: s.id, sandboxImageId: imageId }));
        await heard();
        assertUp(s, mounts);
      } else if (DOWN.has(s.status)) {
        await restart(s, mounts, send);
      } else if (s.status === 'running' || s.status === 'paused') {
        if (!sameMounts(s.mounts, mounts)) await restart(s, mounts, send);
      } else {
        throw new Error(`sandbox ${s.id} is ${s.status}; try again shortly`);
      }
      return { homeDiskId: user.homeDiskId, profileDiskId: user.profileDiskId, sandboxId: s.id };
    }, { claim }), { claim }),

    /**
     * Write one file under the profile disk's profile/ folder, from trusted code outside the sandbox (bots have
     * the profile read-only). `file` is a plain file name such as "index.md".
     */
    seedProfile: (userId, file, text) => exclusive(userId, (lease) => lease.act(async (send) => {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}\.md$/.test(file)) throw new TypeError(`bad profile file name: ${JSON.stringify(file)}`);
      const user = await loadUser(userId);
      if (!user.profileDiskId) throw new Error(`user ${userId} has no profile disk yet`);
      const d = await api.getDisk(user.profileDiskId);
      if (d?.name !== names.profileDisk(userId)) throw new OwnershipError(`disk ${user.profileDiskId} isn't ${names.profileDisk(userId)}; not writing`);
      await send(() => api.putFile(d.id, `profile/${file}`, text, { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 }));
    })),

    /**
     * Rewrite profile/index.md, which every bot of the user gets in its prompt. Trusted code only, as for seedProfile.
     * Bots may be running: it shares the lock with them, and its one change waits for any other. `render` gives the text
     * once it is this one's turn, so of two writes the later one has the later text.
     */
    writeProfile: (userId, render) => locks.run(userId, (lease) => lease.act(async (send) => {
      const user = await loadUser(userId);
      refuseDeletion(user);
      if (!user.profileDiskId) throw new Error(`user ${userId} has no profile disk yet`);
      const d = await api.getDisk(user.profileDiskId);
      if (d?.name !== names.profileDisk(userId)) throw new OwnershipError(`disk ${user.profileDiskId} isn't ${names.profileDisk(userId)}; not writing`);
      const text = await render();
      await send(() => api.putFile(d.id, 'profile/index.md', text, { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 }));
    })),

    /**
     * Rewrite a bot's AGENTS.md (its persona and instructions) while it may be running: same lock and same checks as
     * writeProfile, and the disk must be the one made for this bot. `render` gives the text once it is this one's turn.
     */
    writeAgents: (userId, botId, render, { claim } = {}) => locks.run(userId, (lease) => lease.act(async (send) => {
      await claim?.();
      const user = await loadUser(userId);
      refuseDeletion(user);
      const bot = await loadBot(userId, botId);
      if (bot.deleted || !bot.diskId) throw new Error(`bot ${botId} has no disk to write to`);
      const d = await api.getDisk(bot.diskId);
      if (d?.name !== names.botDisk(botId)) throw new OwnershipError(`disk ${bot.diskId} isn't ${names.botDisk(botId)}; not writing`);
      const text = await render();
      await send(() => api.putFile(d.id, 'AGENTS.md', text, { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 }));
    }, { claim })),

    /**
     * Create the bot's disk and mount it into the user's sandbox (a stop + cold start). `agents` is the text of its
     * AGENTS.md (its job), written before the disk is mounted. claim: called before each change; throws if the work isn't
     * the caller's any more. Whoever has it then calls this again, which picks up from wherever this one stopped.
     */
    addBot: (userId, botId, { agents, claim } = {}) => exclusive(userId, (lease) => mountBot(userId, botId, lease, { agents, claim }), { claim }),

    /**
     * Make a bot from start to end with nothing else changing for this user meanwhile, in any process: another attempt at
     * the same bot waits, and finds it made. draft(own) saves it and gives { botId, agents, write }: what addBot takes, and the
     * notes it starts with (memory-files.js, writing), if they have to be written. publish(own) is called once all of that is done. Each saves
     * in one transaction and calls own(tx) first in it, which throws if another attempt has taken over by now. claim: as for addBot.
     */
    makeBot: (userId, { draft, publish, claim } = {}) => exclusive(userId, async (lease) => {
      const { botId, agents, write } = await draft(lease.own);
      await mountBot(userId, botId, lease, { agents, claim });
      if (write) await inMemory(userId, botId, lease, write, { claim });
      return publish(lease.own);
    }, { claim }),

    /** The person's disk for shared folders, made with their first one and mounted by a cold start. Once they have it there is nothing to do; one that broke off halfway is finished. */
    addShared: async (userId, { claim } = {}) => {
      const now = await loadUser(userId);
      if (now.sharedDiskId && sameMounts((await ownedSandbox(now))?.mounts ?? [], mountsFor(now, await store.listBotDisks(userId)))) return;
      await exclusive(userId, (lease) => lease.act(async (send) => {
        await claim?.();
        let user = await loadUser(userId);
        const s = await ownedSandbox(user);
        if (!s) throw new Error(`user ${userId} has no sandbox; call provisionUser first`);
        const bots = await store.listBotDisks(userId);
        await checkDisks(user, bots);
        await needRoom(userId);
        if (!user.sharedDiskId) await createDisk(names.sharedDisk(userId), (id) => store.updateUser(userId, { sharedDiskId: id }), send);
        user = await loadUser(userId);
        if (!sameMounts(s.mounts, mountsFor(user, bots))) await restart(s, mountsFor(user, bots), send);
      }, { claim }));
    },

    /** Delete one shared folder's files, when nobody works in it any more (its row says it is deleted, so no new run gets it). */
    eraseShared: (userId, folderId, { claim } = {}) => exclusive(userId, async (lease) => {
      await claim?.();
      const user = await loadUser(userId);
      if (!user.sharedDiskId) return;
      const s = await wake(user, lease, claim);
      await lease.act((send) => send(async () => readErased(await printed(s, eraseArgv(GUEST.shared, folderId)))), { claim });
    }),

    /** Unmount the bot's disk (stop + cold start) and delete it. claim: as for addBot. */
    removeBot: (userId, botId, { claim } = {}) => exclusive(userId, (lease) => lease.act(async (send) => {
      await claim?.();
      const bot = await loadBot(userId, botId);
      if (!bot.diskId) return { disk: 'none' };
      const user = await loadUser(userId);
      const s = await ownedSandbox(user);
      const bots = await store.listBotDisks(userId);
      await checkDisks(user, bots, { missingBot: botId });
      if (s) await needRoom(userId);
      // The disk is deleted only once the sandbox is verifiably running without it.
      if (s) await restart(s, mountsFor(user, bots.filter((b) => b.id !== botId)), send);
      const disk = await deleteOwnedDisk(bot.diskId, names.botDisk(botId), send);
      await send.record(() => store.updateBot(botId, { diskId: null }));
      return { disk };
    }, { claim })),

    /**
     * End what is left of work nobody is doing any more: one run's, or without runId all of the user's. Resolves once
     * the sandbox confirms it is over; throws UnresolvedRunError while it can't, or while a live process still has that run.
     */
    settle: (userId, { runId = null, claim, deleting = false } = {}) => locks.run(userId, async (lease) => {
      const user = await loadUser(userId);
      if (!deleting) refuseDeletion(user);
      await claim?.();
      return settleEarlier(user, lease, { runId, claim });
    }),
    /** Users with such work, in every process. */
    abandoned: () => store.listAbandoned(),

    /**
     * Run one event for one bot: wake the sandbox, exec archie-cc-run as the run user, stream its text.
     * Runs of different bots of one user may overlap; add/remove/pause/delete wait for them.
     * Every process of the run lives in its own cgroup (sandbox/run-group), which is killed and confirmed empty
     * before the lock is released, also after a normal exit, an onText error or a broken connection. If that
     * can't be confirmed within settle.waitMs, the run is unresolved: `unresolved: true` next to its result, or an
     * UnresolvedRunError if there is none.
     * approvedOnly: refuse a sandbox whose image hasn't passed the gate. Set it wherever a real login or key is used.
     * claim: called before each change that wakes the sandbox and right before the bot is started; if it throws, that doesn't happen. signal: ends the run.
     * ready: called last before the start is sent, each time it is; if it throws, the bot isn't started and runBot rejects with that.
     * What it has to ask after everything here too, it gives back as a function, for which the same holds.
     * grants: for tools at the relay: mint(connectionId) gives this run's grant for one tool, or null; revoke() ends them all. It is called
     * however the run ends, before the lock is released.
     * inChannel: others can read the answer. The bot then works without its notes, files and logs and without the profile, which are closed to it.
     * othersRead: false only when the owner alone reads the answer. Otherwise the bot isn't told which tools don't work.
     * noTools: none of the person's tools for this run, the ones that never ask either; refused if they have some and the relay is off.
     * noWeb: kept from searching the web for this run, also if its owner lets it.
     * last: goes after everything else the event says, also what is said here about tools.
     * files: what people sent, for this run only (packFiles() in @archie/core). They go to its input, and to a folder on no disk that is gone afterwards.
     * logId: the name of the run's log on the bot's disk, for a run that starts the bot more than once: each start needs its own. Everything else goes by runId.
     * onStep: called with what the bot starts to do, one of STEPS and nothing else. A sandbox image from before this says none. Like onText it isn't awaited; its errors don't count.
     * onText isn't awaited; its first error is returned as textError and the run carries on.
     * @returns {Promise<{ result: object|null, exitCode: number|null, runnerError: string|null, textError: Error|null, unresolved: boolean, wakeMs: number }>}
     */
    runBot: (userId, botId, { event, last = '', files, runId = randomUUID(), logId = runId, resumeSessionId, fork = false, maxTurns, maxMs = 10 * 60_000, claudeBin, onText, onStep, approvedOnly = false, inChannel = false, othersRead = true, noTools = false, noWeb: closedWeb = false, claim, ready, signal, waited, grants, clockEveryMs = 5000 } = {}) =>
      locks.run(userId, (lease) => endingGrants(lease, botId, { grants, claim }, async (used) => {
        const bot = await loadBot(userId, botId);
        if (bot.deleted || !bot.diskId) throw new Error(`bot ${botId} has no disk`);
        if (!event || typeof event !== 'object') throw new TypeError('event must be an object');
        for (const x of [runId, logId]) if (!RUN_ID_RE.test(x)) throw new TypeError(`bad run id: ${JSON.stringify(x)}`);
        const user = await loadUser(userId);
        refuseDeletion(user);
        if (approvedOnly) needApproved(user.sandboxImageId);
        await claim?.();
        await settleEarlier(user, lease, { botId, claim });
        const ownKey = !!await claudeKey(userId);
        const t0 = Date.now();
        await claim?.();
        const s = await wakeOnce(user, lease, claim);
        const wakeMs = Date.now() - t0;
        if (grants) used.s = s;
        const outside = await syncTools(user, s, lease, { botId, claim, grant: grants?.mint, othersRead, noTools });
        const { note: folders, same } = await attachFolders(user, s, lease, botId, claim);
        const noWeb = closedWeb || !!(await loadBot(userId, botId)).noWeb;
        if (noWeb && IMAGES_WITHOUT_NO_WEB.includes(user.sandboxImageId)) throw new TypeError('this sandbox image can’t keep a bot from the web');
        const botDir = names.botPath(botId);
        const handle = randomUUID();
        // With cards, the run's own time stops while it waits for an answer (clock.js); the sandbox is told the longest it may take.
        const longest = waited ? CAP_MS : maxMs;
        const argv = [runnerBin, '--bot-dir', botDir, '--user-dir', GUEST.user, '--home-dir', GUEST.home,
          '--event', JSON.stringify(outside?.note || (folders && !inChannel) || last ? { ...event, text: `${event.text ?? ''}${outside?.note ?? ''}${inChannel ? '' : folders}${last}` } : event), '--max-ms', String(longest), '--run-id', logId];
        if (noWeb) argv.push('--no-web');
        if (inChannel) argv.push('--channel-dir', `${CHANNEL_ROOT}/${botId}`);
        // Always, so that a run that is given none can't look at another bot's either.
        const input = files?.length ? packFiles(files) : undefined;
        if (!IMAGES_WITHOUT_FILES.includes(user.sandboxImageId)) argv.push('--files-dir', `${CHANNEL_ROOT}/${botId}`, ...(input ? ['--files'] : []));
        else if (input) throw new TypeError('this sandbox image takes no files');
        if (resumeSessionId) argv.push('--resume', resumeSessionId, ...(fork ? ['--fork'] : [])); // only for a runner that said it can (canFork)
        if (maxTurns) argv.push('--max-turns', String(maxTurns));
        if (claudeBin) argv.push('--claude', claudeBin);
        if (ownKey) argv.push('--own-api-key', KEY_PLACEHOLDER);
        if (outside?.dir) argv.push('--tools-dir', outside.dir, '--tools-down', '', ...(outside.asks ? ['--tools-ask'] : []));

        // For undo: how its files are now. Not kept for a channel, where it can't write to them.
        const command = keepingFirst(botDir, inChannel ? null : runId, argv);

        let result = null;
        let exitCode = null;
        let textError = null;
        const noteText = (err) => { textError ??= err instanceof Error ? err : new Error(String(err)); };
        let pending = '';
        let stderr = '';
        const dec = new TextDecoder();
        const errDec = new TextDecoder();
        const take = (line) => {
          if (!line.trim()) return;
          let msg;
          try { msg = withoutKeys(userId, JSON.parse(line)); } catch { return; }
          if (msg?.type === 'text' && typeof msg.text === 'string') {
            try { Promise.resolve(onText?.(msg.text)).catch(noteText); } catch (err) { noteText(err); }
          }
          else if (msg?.type === 'step' && STEPS.includes(msg.step)) { try { onStep?.(msg.step); } catch { /* only shown */ } }
          else if (msg?.type === 'result') { result = { ...msg }; delete result.type; }
        };
        // On record before Archil can accept the exec, so a crash from here on still leaves the run to settle.
        await store.addLaunch({ handle, userId, botId, sandboxId: s.id, runId, leaseId: lease.id });
        let failure = null;
        const clock = waited ? runClock({ activeMs: maxMs, capMs: CAP_MS, waited: () => waited(runId), every: clockEveryMs }) : null;
        const stopped = AbortSignal.any([lease.signal, ...(signal ? [signal] : []), ...(clock ? [clock.signal] : [])]);
        try {
          await whileHeld(lease, async () => {
            const proc = await api.run(s.id, [groupBin, 'start', handle, RUN_USER.name, ...command], {
              user: 'root', cwd: '/', timeoutSeconds: Math.ceil(longest / 1000) + RESULT_GRACE_S, ...(input && { input }), // run-group drops to RUN_USER
            });
            for await (const { stream, data } of proc.output) {
              if (stopped.aborted) return;
              if (stream === 'stderr') { stderr = (stderr + errDec.decode(data, { stream: true })).slice(-STDERR_KEEP); continue; }
              pending += dec.decode(data, { stream: true });
              let i;
              while ((i = pending.indexOf('\n')) >= 0) { take(pending.slice(0, i)); pending = pending.slice(i + 1); }
            }
            take(pending);
            ({ exitCode } = await proc.wait());
          // After the caller's question, which may take a while: the folders, unless others can read the run (they are closed to it), and whether it may still search the web.
          // Before each request, as what it sends was packed before. It doesn't start with a search its owner has turned off; the next try is packed without.
          }, { claim, ready: async () => { const last = await ready?.(); if (!inChannel) await same(); if (!noWeb && (await loadBot(userId, botId)).noWeb) throw new UnresolvedRunError(`searching the web was turned off for bot ${botId} while its run was being prepared`); await last?.(); }, signal: stopped });
        } catch (err) {
          if (err instanceof NotStarted) {
            await store.removeLaunch(handle);
            clock?.stop();
            throw err.cause;
          }
          failure = err; // even a refused start is checked below: it may have gone through before the error
        }
        clock?.stop();
        let over = await confirmEnded(s.id, handle);
        // If clearing the record fails, the run stays unresolved and a later call confirms it again.
        if (over) over = await store.removeLaunch(handle).then(() => true, () => false);
        if (!over) {
          if (!result) throw Object.assign(new UnresolvedRunError(`run ${runId} could not be confirmed over`, { cause: failure }), { started: true });
        }
        if (failure && !result) throw failure;
        if (clock?.why && !result) throw clock.signal.reason; // its time (or the longest time) was up: ended by us, the same for the worker as any run that failed
        return { result, exitCode, runnerError: result ? null : (withoutKeys(userId, stderr.trim()) || 'archie-cc-run gave no result'), textError, unresolved: !over, wakeMs };
      })),

    /**
     * One answer to somebody who isn't the owner (guest.js), next to the owner's runs and never instead of them: the bot's disk, session and
     * tools play no part, only what the owner lets others use (bot.tools). On record as a launch of that bot, and confirmed over like a run. claim, ready, signal: as for runBot.
     * A reply that copies a long part of the bot's instructions is no answer either.
     * grants: for linear among the tools, while the relay is on: mint(connectionId) gives this answer's grant or null, revoke() ends it, waited() says how long the
     * owner has been asked for, ms. That time doesn't count, up to GUEST_ASKS_CAP_MS. Without grants, or without a connected Linear, it answers without it.
     * channels: { last, found } when it may ask to see channels (guestPrompt): what it was given of them so far, and whether it can't ask again.
     * reminders: may people ask it for one? Then it is told how to say that they do.
     * chat instead of earlier and message: nobody asked, and the reason is 'quiet' when the bot has nothing to add.
     * usedFor: what it is for (USED_FOR in packages/db/src/plan-use.js), or left out when it is part of the run `id`.
     * plan instead of all of that: { system, input }, a question of archie's own with its own instructions (apps/worker/src/asked-wakes.js). Never any tool, and no bot's words.
     * @returns {Promise<{ ok: true, reply: string } | { ok: false, reason: string, detail?: string }>}
     */
    guestReply: (userId, botId, { id, bot = {}, remembered, earlier, message, channels, chat, plan, usedFor, reminders, claim, ready, signal, grants, clockEveryMs = 5000, maxMs = !chat && bot.tools?.length ? GUEST_TOOLS_MAX_MS : GUEST_MAX_MS }) => locks.run(userId, async (lease) => {
      const asks = !chat && !plan && !!grants && !!bot.tools?.includes('linear');
      const longest = asks ? GUEST_ASKS_CAP_MS : maxMs;
      let clock = null;
      try {
        if ((await loadBot(userId, botId)).deleted) throw new Error(`bot ${botId} is gone`);
        const user = await loadUser(userId);
        refuseDeletion(user);
        needApproved(user.sandboxImageId);
        const ownKey = !!await claudeKey(userId);
        await claim?.();
        await settleEarlier(user, lease, { botId, claim });
        const s = await wakeOnce(user, lease, claim);
        if (asks) clock = runClock({ activeMs: maxMs, capMs: longest, waited: grants.waited, every: clockEveryMs });
        const stopped = AbortSignal.any([lease.signal, clock?.signal ?? AbortSignal.timeout(maxMs), ...(signal ? [signal] : [])]);
        const launch = async (what, { input, ready: may } = {}) => {
          const handle = randomUUID();
          await store.addLaunch({ handle, userId, botId, sandboxId: s.id, runId: id, leaseId: lease.id });
          let stdout = '';
          let exitCode = null;
          let failure = null;
          try {
            await whileHeld(lease, async () => {
              const proc = await api.run(s.id, [groupBin, 'start', handle, 'root', ...what], { user: 'root', cwd: '/', timeoutSeconds: Math.ceil(longest / 1000) + RESULT_GRACE_S, ...(input && { input }) });
              const dec = new TextDecoder();
              for await (const { stream, data } of proc.output) {
                if (stopped.aborted) return;
                if (stream === 'stdout' && stdout.length < 1e6) stdout += dec.decode(data, { stream: true });
              }
              ({ exitCode } = await proc.wait());
            }, { claim, ready: may, signal: stopped });
          } catch (err) {
            if (err instanceof NotStarted) {
              await store.removeLaunch(handle);
              throw err.cause;
            }
            failure = err;
          }
          // Not confirmed over: it stays on record, and is ended before anything else of this bot starts.
          const over = await confirmEnded(s.id, handle);
          if (over) await store.removeLaunch(handle).catch(() => {});
          if (failure) throw failure;
          return { stdout, exitCode, over };
        };
        if (!ownKey) {
          // Without what people wrote: this may take some seconds, and whether that may be passed on is asked again after it.
          const { exitCode, over } = await launch(renewArgv());
          if (!over) throw new UnresolvedRunError('renewing the Claude sign-in could not be confirmed over');
          if (exitCode !== 0) return readGuest({ stdout: '', exitCode });
        }
        const linear = asks ? await lease.act((send) => guestTool(user, s, send, botId, grants.mint), { claim }) : null;
        const has = { ...bot, ...(reminders && { reminds: true }), tools: bot.tools?.filter((t) => (linear ? t === 'linear' : t !== 'linear')) };
        // private: said with the help of Linear. One that can search isn't given those words: a search would carry them out of the channel.
        const [older, before] = [remembered, earlier].map((said) => said?.flatMap(({ private: hidden, ...e }) => (!hidden || !has.tools?.includes('web_search') ? [e] : e.text ? [{ from: e.from, text: e.text }] : [])));
        const { stdout, exitCode } = await launch(guestArgv({ bot: channels ? { ...has, reads: channels.last ? 'last' : 'ask' } : has, joining: !!chat, system: plan?.system, ownKey }), { input: guestInput({ remembered: older, earlier: before, message, channels: channels?.found, chat, plan: plan?.input, linear }), ready });
        await onUse({ userId, botId, id, usedFor, usage: usedOf(stdout) }).catch((err) => log('use not kept', { bot: botId, code: err?.code }));
        const out = readGuest({ stdout, exitCode });
        if (chat && out.ok && staysQuiet(out.reply)) return { ok: false, reason: 'quiet' };
        return out.ok && !plan && copiesInstructions(out.reply, bot) ? { ok: false, reason: 'copies_instructions' } : out;
      } finally {
        clock?.stop();
        if (asks) await grants.revoke().catch(() => {}); // the relay asks whether the message is still being answered every time, so it ends with that even so
      }
    }),

    /**
     * What a bot remembers (see memory-files.js), after forgetting some of it if `forget` says so. Wakes the sandbox. The
     * bot may be running: this neither waits for it nor stops it. claim: as for addBot. whole: every file with all of its text, the index as one of them.
     * @param {ReturnType<typeof import('./memory-files.js').forgetting>} [forget]
     */
    botMemory: (userId, botId, forget = null, { claim, whole = false } = {}) => locks.run(userId, (lease) => inMemory(userId, botId, lease, forget, { claim, whole })),

    /**
     * The earlier states of a bot's files (undo-files.js), what going back to one would change, or going back to it. That last one waits
     * for whatever runs for this person, and nothing runs until it is over. claim: as for addBot.
     * @param {ReturnType<typeof import('./undo-files.js').undoing>} ask
     */
    botUndo: async (userId, botId, ask, { claim } = {}) => {
      const go = (lease) => onItsDisk(userId, botId, lease, 'undo', (dir) => undoArgv(dir, ask), undefined, claim);
      return readUndo(await (ask.undo === undefined ? locks.run(userId, go) : exclusive(userId, go, { claim })));
    },

    /**
     * Open Anthropic's own sign-in (`claude auth login`, nothing else) on a terminal in the user's sandbox. It holds
     * the user's lock: no bot runs while the person types, and it waits for, or is refused by, a run that isn't over.
     * What is typed and printed passes through here and is never stored or logged.
     * @param {{ cols: number, rows: number, onOutput: (data: Uint8Array) => void, signal?: AbortSignal, maxMs?: number, claim?: () => Promise<void> }} o  claim: as for addBot, and asked right before it opens
     * @returns {Promise<{ write: (text: string) => Promise<void>, resize: (size: {cols: number, rows: number}) => Promise<void>,
     *   close: () => void, done: Promise<{ exitCode: number|null, unresolved: boolean }> }>}  done: after every process of it
     *   is gone, or unresolved if that couldn't be confirmed
     */
    openLogin: (userId, { cols, rows, onOutput, signal, claim, maxMs = 10 * 60_000 }) => new Promise((opened, failed) => {
      let finish;
      const done = new Promise((r) => { finish = r; });
      exclusive(userId, async (lease) => {
        signal?.throwIfAborted();
        const user = await loadUser(userId);
        needApproved(user.sandboxImageId);
        await claudeKey(userId); // throws while a key is still being removed
        const s = await wake(user, lease, claim);
        signal?.throwIfAborted();
        let exitCode = null;
        let close;
        const closed = new Promise((r) => { close = r; });
        const timer = setTimeout(close, maxMs);
        signal?.addEventListener('abort', close, { once: true });
        await alone(userId, lease, s, 'sign-in', async (handle) => {
          signal?.throwIfAborted();
          const term = await api.openTerminal(s.id, [groupBin, 'start', handle, RUN_USER.name, ...LOGIN_ARGV], {
            user: 'root', cwd: '/', cols, rows, timeoutSeconds: Math.ceil(maxMs / 1000) + RESULT_GRACE_S,
          });
          opened({ write: (text) => term.write(text), resize: (size) => term.resize(size), close, done });
          const pump = (async () => {
            for await (const { data } of term.output) onOutput(data);
            ({ exitCode } = await term.wait());
          })();
          pump.catch(() => {}); // a broken connection: ended below like a close
          await Promise.race([pump.catch(() => {}), closed]);
        }, claim).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', close); });
        return exitCode;
      }, { claim }).then((exitCode) => finish({ exitCode, unresolved: false }),
        (err) => { failed(err); finish({ exitCode: null, unresolved: err instanceof UnresolvedRunError }); });
    }),

    /**
     * Ask Claude Code for a one-word reply, with no tools, to see whether the user's sign-in or key works.
     * claim: as for addBot, and asked right before Claude is.
     * @returns {Promise<{ ok: boolean, reason: string|null, detail: string|null }>}  see readCheck()
     */
    checkClaude: (userId, { claim } = {}) => exclusive(userId, async (lease) => {
      const user = await loadUser(userId);
      needApproved(user.sandboxImageId);
      const ownKey = !!await claudeKey(userId);
      return ask(userId, lease, await wake(user, lease, claim), ownKey, claim);
    }, { claim }),

    /**
     * Try a key that isn't the user's yet: put it into the egress policy, check it, and let `keep` decide from the
     * answer and save it. Unless that returns true, the policy from before is put back, without needing the store.
     * If this rejects, the policy may still hold the new key: call applyClaudeKey before Claude is used again.
     * claim: as for addBot. Putting the policy back is not asked: that has to happen whoever may still use archie.
     * onSend: called right before the machine is first sent the key. If this rejects without that, there is nothing to put back.
     * @param {(check: { ok: boolean, reason: string|null, detail: string|null }) => Promise<boolean>} keep
     */
    tryClaudeKey: (userId, key, keep, { claim, onSend } = {}) => exclusive(userId, async (lease) => {
      const user = await loadUser(userId);
      needApproved(user.sandboxImageId);
      const s = await wake(user, lease, claim);
      // After waking, which may have taken a tool out. One taken away from here on is still recorded, and goes next.
      const before = await networkOf(userId, user.sandboxImageId);
      const trying = await networkOf(userId, user.sandboxImageId, key);
      let sent = false;
      let kept = false;
      try {
        await lease.act((send) => send(() => { sent = true; onSend?.(); return api.updateNetwork(s.id, trying); }), { claim });
        const check = await ask(userId, lease, s, true, claim);
        await lease.hold();
        kept = await keep(check);
        return check;
      } finally {
        if (sent && !kept) await lease.act((send) => send(() => api.updateNetwork(s.id, before ?? {})));
      }
    }, { claim }),

    /** Put the user's current choice (own API key or not) into the sandbox's egress policy. No run is going on then. claim: as for addBot. */
    applyClaudeKey: (userId, { claim } = {}) => exclusive(userId, async (lease) => {
      const user = await loadUser(userId);
      if (await claudeKey(userId, { forPolicy: true })) needApproved(user.sandboxImageId); // before waking anything
      const s = await wake(user, lease, claim);
      const policy = await networkOf(userId, user.sandboxImageId); // after it: waking may have taken a tool out
      await lease.act((send) => send(() => api.updateNetwork(s.id, policy ?? {})), { claim });
    }, { claim }),

    /**
     * A tool was disconnected, or taken from a bot: take its key, address and mount out of the sandbox now. Runs may be
     * going on; the tool stops working in them. If this fails, the next to use the sandbox does it first (wake).
     */
    applyTools: (userId) => locks.run(userId, async (lease) => {
      const user = await loadUser(userId);
      refuseDeletion(user);
      if (!user.sandboxId) {
        await tools.settled(userId, await tools.forSandbox(userId));
        return;
      }
      const s = await wakeOnce(user, lease);
      if (await tools.pending(userId)) await syncTools(user, s, lease); // that wake had begun before this was taken away
    }),

    /**
     * Before the relay takes over: take what direct tools left in the person's sandbox out of it, asleep or not. Their keys
     * and addresses in the network rules, the mounts, and the programs behind those, which a pause keeps. Waits for runs. The
     * sandbox is started cold, because resuming would bring old programs back; then it is looked at, and stopped. Nothing is
     * deleted: the next message starts it again. Rejects unless all of it is shown to be gone. claim: as for addBot.
     * @returns {Promise<string|null>}  the id of the sandbox it was done for. null: they have none that Archil knows
     */
    clearTools: (userId, { claim } = {}) => exclusive(userId, (lease) => lease.act(async (send) => {
      const user = await loadUser(userId);
      const s = await ownedSandbox(user);
      if (!s) return null;
      if (!(await tools?.forSandbox(userId))?.relay) throw new Error('tools still work with keys in the sandbox; nothing changed');
      const bots = await store.listBotDisks(userId);
      const mounts = mountsFor(user, bots);
      await checkDisks(user, bots);
      await needRoom(userId);
      try {
        await restart(s, mounts, send);
        await takeOut(user, s, send);
      } finally {
        const now = await ownedSandbox(user);
        if (now) await stop(now, send);
      }
      return s.id;
    }, { claim }), { claim }),

    /**
     * The ids of all sandboxes at Archil with this deployment's labels, on record or not. Only for comparing with the record: one that
     * isn't on it was made without us hearing of it, and is never touched. Rejects unless the list is complete.
     */
    listMachines: async () => api.listAllSandboxIds({ ...labels, ...names.deploymentLabels }),

    /** Pause the user's sandbox (memory kept). No-op unless it is running. */
    pauseUser: (userId) => exclusive(userId, (lease) => lease.act(async (send) => {
      const s = await ownedSandbox(await loadUser(userId));
      if (!s || s.status !== 'running') return s?.status ?? 'none';
      const after = await send(() => api.pauseSandbox(s.id));
      if (after?.status !== 'paused') throw new Error(`sandbox ${s.id} is ${after?.status} after a pause`);
      return after.status;
    })),

    /** Make sure the user's sandbox is running (resume, or cold start if it was stopped). */
    resumeUser: (userId) => exclusive(userId, async (lease) => (await wake(await loadUser(userId), lease)).status),

    /**
     * Delete everything provisioned for the user: the sandbox, every bot disk, the profile disk and the home
     * disk (by id, without reading it). Each record is cleared only after its resource is gone.
     */
    deleteUser: (userId, { claim } = {}) => exclusive(userId, (lease) => lease.act(async (send) => {
      const user = await loadUser(userId);
      const out = { sandbox: 'none', bots: {}, profile: 'none', home: 'none' };
      const s = await ownedSandbox(user);
      const bots = await store.listBotDisks(userId);
      await checkDisks(user, bots, { allowMissing: true });
      if (s) {
        await stop(s, send);
        out.sandbox = (await send(() => api.deleteSandbox(s.id))) ? 'deleted' : 'missing';
      } else if (user.sandboxId) out.sandbox = 'missing';
      if (user.sandboxId) await send.record(() => store.updateUser(userId, { sandboxId: null, sandboxImageId: null }));
      for (const b of bots) {
        out.bots[b.id] = await deleteOwnedDisk(b.diskId, names.botDisk(b.id), send);
        await send.record(() => store.updateBot(b.id, { diskId: null }));
      }
      if (user.profileDiskId) {
        out.profile = await deleteOwnedDisk(user.profileDiskId, names.profileDisk(userId), send);
        await send.record(() => store.updateUser(userId, { profileDiskId: null }));
      }
      if (user.sharedDiskId) {
        out.shared = await deleteOwnedDisk(user.sharedDiskId, names.sharedDisk(userId), send);
        await send.record(() => store.updateUser(userId, { sharedDiskId: null }));
      }
      if (user.homeDiskId) {
        out.home = await deleteOwnedDisk(user.homeDiskId, names.homeDisk(userId), send);
        await send.record(() => store.updateUser(userId, { homeDiskId: null }));
      }
      return out;
    }, { claim }), { deleting: true, claim }),
  };
}
