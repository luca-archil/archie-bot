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
import { randomUUID } from 'node:crypto';
import { createLocalLocks } from './locks.js';
import { GUEST, RUN_USER, namesFor, assertId } from './names.js';
import { CHECK_ARGV, LOGIN_ARGV, KEY_PLACEHOLDER, networkWithKey, readCheck } from './claude-login.js';

export class OwnershipError extends Error {}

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
 * @param {string|null} [o.approvedImageId]  the image that passed the gate. openLogin, checkClaude and adding a key
 *   refuse any sandbox not made from it. null: all of them.
 * @param {ReturnType<typeof createLocalLocks>} [o.locks]  createPgLocks(db) when more than one process works on these users
 */
export function createProvisioner({
  api, store, imageId, names = namesFor(), sandbox = {}, network = DEFAULT_NETWORK, runnerBin = 'archie-cc-run',
  groupBin = '/opt/archie/bin/run-group', labels = {}, settle = {}, claudeKey = async () => null, approvedImageId = null,
  locks = createLocalLocks(),
}) {
  if (!api || !store) throw new TypeError('api and store are required');
  if (!imageId) throw new TypeError('imageId is required (build it with buildSandboxImage)');
  const shape = { ...DEFAULT_SANDBOX, ...sandbox };
  const { waitMs, retryMs, callMs } = { waitMs: 60_000, retryMs: 5000, callMs: 20_000, ...settle };
  const waking = new Map();

  async function loadUser(userId) {
    assertId('user', userId);
    const user = await store.getUser(userId);
    if (!user) throw new Error(`user ${userId} not found`);
    return user;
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
      // Read-only: bots read the profile; only seedProfile (trusted code, outside the sandbox) writes it.
      { diskId: user.profileDiskId, path: GUEST.user, readOnly: true },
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
  /** The egress policy for this user in a sandbox made from that image. */
  async function networkOf(userId, sandboxImageId) {
    const key = await claudeKey(userId, { forPolicy: true });
    if (key) needApproved(sandboxImageId);
    return networkWithKey(network, key);
  }

  async function stop(s) {
    if (DOWN.has(s.status)) return;
    const after = await api.stopSandbox(s.id);
    if (!DOWN.has(after?.status)) throw new Error(`sandbox ${s.id} is ${after?.status} after a stop`);
  }

  /** Cold-start with these mounts. Callers have already run checkDisks. */
  async function restart(s, mounts) {
    await stop(s);
    return assertUp(await api.startSandbox(s.id, { mounts }), mounts);
  }

  async function createDisk(name, record) {
    const d = await api.createDisk({
      name,
      rootAttrs: { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o700 },
    });
    await record(d.id);
    return d.id;
  }

  /** Delete a recorded disk after checking it is the one we created. 'missing' if it was already gone. */
  async function deleteOwnedDisk(id, name) {
    const d = await api.getDisk(id);
    if (!d) return 'missing';
    if (d.name !== name) throw new OwnershipError(`disk ${id} is named ${d.name}, expected ${name}; not deleting`);
    return (await api.deleteDisk(id)) ? 'deleted' : 'missing';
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

  async function wake(user) {
    const s = await ownedSandbox(user);
    if (!s) throw new Error(`user ${user.id} has no sandbox`);
    const bots = await store.listBotDisks(user.id);
    const mounts = mountsFor(user, bots);
    if (s.status === 'running') return assertUp(s, mounts);
    if (s.status === 'paused') {
      // Checked before resuming, because that brings its saved processes back to life on these mounts.
      assertMounts(s, mounts);
      await checkDisks(user, bots);
      return assertUp(await api.resumeSandbox(s.id), mounts);
    }
    if (DOWN.has(s.status)) {
      await checkDisks(user, bots);
      return restart(s, mounts);
    }
    throw new Error(`sandbox ${s.id} is ${s.status}; try again shortly`);
  }
  /** Concurrent runs of one user share a single wake-up. */
  function wakeOnce(user) {
    if (!waking.has(user.id)) {
      waking.set(user.id, wake(user).finally(() => waking.delete(user.id)));
    }
    return waking.get(user.id);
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
   */
  async function settleEarlier(user, botId = null) {
    for (const run of await store.listLaunches(user.id)) {
      // A sign-in or check (no bot) holds up every bot.
      if (botId && run.botId && run.botId !== botId) continue;
      // Someone's work in progress, here or in another process.
      if (await locks.isLive(user.id, run.leaseId)) continue;
      let over;
      let cause;
      try {
        let s = assertOwned(await api.getSandbox(run.sandboxId), user);
        if (s?.status === 'paused' && s.id === user.sandboxId) s = await wakeOnce(user);
        over = !s || DOWN.has(s.status) || await endRun(s.id, run.handle);
        if (over) await store.removeLaunch(run.handle);
      } catch (err) {
        over = false;
        cause = err;
      }
      if (!over) throw new UnresolvedRunError(`an earlier run (${run.runId}) ${run.botId ? `of bot ${run.botId} ` : ''}may still be running in sandbox ${run.sandboxId}; nothing changed`, { cause });
    }
  }
  /** An operation that must not overlap a run: waits for runs, and refuses while one is unresolved. */
  const exclusive = (userId, fn) => locks.change(userId, async (lease) => {
    await settleEarlier(await loadUser(userId));
    return fn(lease);
  });
  /** Rejects when the lease is lost: what was started under it must then be ended. */
  const whileHeld = (lease, promise) => new Promise((resolve, reject) => {
    const lost = () => reject(lease.signal.reason);
    if (lease.signal.aborted) lost(); else lease.signal.addEventListener('abort', lost, { once: true });
    promise.then(resolve, reject).finally(() => lease.signal.removeEventListener('abort', lost));
  });

  /**
   * Run something that isn't a bot's run (a sign-in or check) under the user's exclusive lock. On record before it starts;
   * afterwards it is confirmed over, or the sandbox is stopped. If neither works it stays on record, and no bot runs
   * and nothing changes for this user until a later call settles it.
   */
  async function alone(userId, lease, s, runId, fn) {
    const handle = randomUUID();
    await store.addLaunch({ handle, userId, botId: null, sandboxId: s.id, runId, leaseId: lease.id });
    let out;
    let failure = null;
    try { out = await whileHeld(lease, fn(handle)); } catch (err) { failure = err; }
    const over = await confirmEnded(s.id, handle)
      // Without the lease, others may be using the sandbox: not ours to stop any more.
      || !lease.signal.aborted && await within(callMs, api.getSandbox(s.id)).then((now) => now && stop(now)).then(() => true, () => false);
    if (!over) throw Object.assign(new UnresolvedRunError(`the ${runId} in sandbox ${s.id} could not be confirmed over`, { cause: failure }), { started: true });
    await store.removeLaunch(handle);
    if (failure) throw failure;
    return out;
  }

  /** One request to Claude with no tools, in a sandbox that is up. */
  async function ask(userId, lease, s, ownKey) {
    let stdout = '';
    let exitCode;
    await alone(userId, lease, s, 'check', async (handle) => {
      const proc = await api.run(s.id, [groupBin, 'start', handle, RUN_USER.name, 'env', ...(ownKey ? [`ANTHROPIC_API_KEY=${KEY_PLACEHOLDER}`] : []), ...CHECK_ARGV],
        { user: 'root', cwd: '/', timeoutSeconds: 120 });
      const dec = new TextDecoder();
      for await (const { stream, data } of proc.output) if (stream === 'stdout' && stdout.length < 1e6) stdout += dec.decode(data, { stream: true });
      ({ exitCode } = await proc.wait());
    });
    return readCheck({ stdout, exitCode, ownKey });
  }

  return {
    names,
    mountsFor,
    imageId,
    /** New sandboxes may hold a Claude login or key. */
    approved: !!approvedImageId && approvedImageId === imageId,

    /**
     * Create (or finish creating) the user's home and profile disks and sandbox. Safe to call again. A sandbox made
     * from another image is replaced; everything worth keeping is on the disks.
     */
    provisionUser: (userId) => exclusive(userId, async () => {
      let user = await loadUser(userId);
      const bots = await store.listBotDisks(userId);
      let s = await ownedSandbox(user);
      await checkDisks(user, bots);
      if (!user.homeDiskId) {
        await createDisk(names.homeDisk(userId), (id) => store.updateUser(userId, { homeDiskId: id }));
      }
      if (!user.profileDiskId) {
        await createDisk(names.profileDisk(userId), (id) => store.updateUser(userId, { profileDiskId: id }));
      }
      user = await loadUser(userId);
      const mounts = mountsFor(user, bots);
      const policy = await networkOf(userId, s && user.sandboxImageId === imageId ? user.sandboxImageId : imageId);
      if (s && user.sandboxImageId !== imageId) {
        await stop(s);
        await api.deleteSandbox(s.id);
        await store.updateUser(userId, { sandboxId: null, sandboxImageId: null });
        s = null;
      }
      if (!s) {
        s = await api.createSandbox({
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
        // Recorded before its state is checked, so a failed one can be retried or deleted.
        await store.updateUser(userId, { sandboxId: s.id, sandboxImageId: imageId });
        assertUp(s, mounts);
      } else if (DOWN.has(s.status)) {
        await restart(s, mounts);
      } else if (s.status === 'running' || s.status === 'paused') {
        if (!sameMounts(s.mounts, mounts)) await restart(s, mounts);
      } else {
        throw new Error(`sandbox ${s.id} is ${s.status}; try again shortly`);
      }
      return { homeDiskId: user.homeDiskId, profileDiskId: user.profileDiskId, sandboxId: s.id };
    }),

    /**
     * Write one file under the profile disk's profile/ folder, from trusted code outside the sandbox (bots have
     * the profile read-only). `file` is a plain file name such as "index.md".
     */
    seedProfile: (userId, file, text) => exclusive(userId, async () => {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}\.md$/.test(file)) throw new TypeError(`bad profile file name: ${JSON.stringify(file)}`);
      const user = await loadUser(userId);
      if (!user.profileDiskId) throw new Error(`user ${userId} has no profile disk yet`);
      const d = await api.getDisk(user.profileDiskId);
      if (d?.name !== names.profileDisk(userId)) throw new OwnershipError(`disk ${user.profileDiskId} isn't ${names.profileDisk(userId)}; not writing`);
      await api.putFile(d.id, `profile/${file}`, text, { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 });
    }),

    /**
     * Create the bot's disk and mount it into the user's sandbox (a stop + cold start). `agents` is the text of its
     * AGENTS.md (its job), written before the disk is mounted.
     */
    addBot: (userId, botId, { agents } = {}) => exclusive(userId, async () => {
      const bot = await loadBot(userId, botId);
      if (bot.deleted) throw new Error(`bot ${botId} is deleted`);
      const user = await loadUser(userId);
      const s = await ownedSandbox(user);
      if (!s) throw new Error(`user ${userId} has no sandbox; call provisionUser first`);
      await checkDisks(user, await store.listBotDisks(userId));
      const diskId = bot.diskId
        ?? await createDisk(names.botDisk(botId), (id) => store.updateBot(botId, { diskId: id }));
      if (agents !== undefined) await api.putFile(diskId, 'AGENTS.md', agents, { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 });
      await restart(s, mountsFor(user, await store.listBotDisks(userId)));
      return { diskId, path: names.botPath(botId) };
    }),

    /** Unmount the bot's disk (stop + cold start) and delete it. */
    removeBot: (userId, botId) => exclusive(userId, async () => {
      const bot = await loadBot(userId, botId);
      if (!bot.diskId) return { disk: 'none' };
      const user = await loadUser(userId);
      const s = await ownedSandbox(user);
      const bots = await store.listBotDisks(userId);
      await checkDisks(user, bots, { missingBot: botId });
      // The disk is deleted only once the sandbox is verifiably running without it.
      if (s) await restart(s, mountsFor(user, bots.filter((b) => b.id !== botId)));
      const disk = await deleteOwnedDisk(bot.diskId, names.botDisk(botId));
      await store.updateBot(botId, { diskId: null });
      return { disk };
    }),

    /**
     * Run one event for one bot: wake the sandbox, exec archie-cc-run as the run user, stream its text.
     * Runs of different bots of one user may overlap; add/remove/pause/delete wait for them.
     * Every process of the run lives in its own cgroup (sandbox/run-group), which is killed and confirmed empty
     * before the lock is released, also after a normal exit, an onText error or a broken connection. If that
     * can't be confirmed within settle.waitMs, the run is unresolved: `unresolved: true` next to its result, or an
     * UnresolvedRunError if there is none.
     * approvedOnly: refuse a sandbox whose image hasn't passed the gate. Set it wherever a real login or key is used.
     * onText isn't awaited; its first error is returned as textError and the run carries on.
     * @returns {Promise<{ result: object|null, exitCode: number|null, runnerError: string|null, textError: Error|null, unresolved: boolean, wakeMs: number }>}
     */
    runBot: (userId, botId, { event, runId = randomUUID(), resumeSessionId, maxTurns, maxMs = 10 * 60_000, claudeBin, onText, approvedOnly = false } = {}) =>
      locks.run(userId, async (lease) => {
        const bot = await loadBot(userId, botId);
        if (bot.deleted || !bot.diskId) throw new Error(`bot ${botId} has no disk`);
        if (!event || typeof event !== 'object') throw new TypeError('event must be an object');
        if (!RUN_ID_RE.test(runId)) throw new TypeError(`bad run id: ${JSON.stringify(runId)}`);
        const user = await loadUser(userId);
        if (approvedOnly) needApproved(user.sandboxImageId);
        await settleEarlier(user, botId);
        const ownKey = !!await claudeKey(userId);
        const t0 = Date.now();
        const s = await wakeOnce(user);
        const wakeMs = Date.now() - t0;
        const botDir = names.botPath(botId);
        const handle = randomUUID();
        const argv = [groupBin, 'start', handle, RUN_USER.name, runnerBin, '--bot-dir', botDir, '--user-dir', GUEST.user, '--home-dir', GUEST.home,
          '--event', JSON.stringify(event), '--max-ms', String(maxMs), '--run-id', runId];
        if (resumeSessionId) argv.push('--resume', resumeSessionId);
        if (maxTurns) argv.push('--max-turns', String(maxTurns));
        if (claudeBin) argv.push('--claude', claudeBin);
        if (ownKey) argv.push('--own-api-key', KEY_PLACEHOLDER);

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
          try { msg = JSON.parse(line); } catch { return; }
          if (msg?.type === 'text' && typeof msg.text === 'string') {
            try { Promise.resolve(onText?.(msg.text)).catch(noteText); } catch (err) { noteText(err); }
          }
          else if (msg?.type === 'result') { result = { ...msg }; delete result.type; }
        };
        // On record before Archil can accept the exec, so a crash from here on still leaves the run to settle.
        await store.addLaunch({ handle, userId, botId, sandboxId: s.id, runId, leaseId: lease.id });
        let failure = null;
        try {
          await whileHeld(lease, (async () => {
            const proc = await api.run(s.id, argv, {
              user: 'root', cwd: '/', timeoutSeconds: Math.ceil(maxMs / 1000) + RESULT_GRACE_S, // run-group drops to RUN_USER
            });
            for await (const { stream, data } of proc.output) {
              if (lease.signal.aborted) return;
              if (stream === 'stderr') { stderr = (stderr + errDec.decode(data, { stream: true })).slice(-STDERR_KEEP); continue; }
              pending += dec.decode(data, { stream: true });
              let i;
              while ((i = pending.indexOf('\n')) >= 0) { take(pending.slice(0, i)); pending = pending.slice(i + 1); }
            }
            take(pending);
            ({ exitCode } = await proc.wait());
          })());
        } catch (err) {
          failure = err; // even a refused start is checked below: it may have gone through before the error
        }
        let over = await confirmEnded(s.id, handle);
        // If clearing the record fails, the run stays unresolved and a later call confirms it again.
        if (over) over = await store.removeLaunch(handle).then(() => true, () => false);
        if (!over) {
          if (!result) throw Object.assign(new UnresolvedRunError(`run ${runId} could not be confirmed over`, { cause: failure }), { started: true });
        }
        if (failure && !result) throw failure;
        return { result, exitCode, runnerError: result ? null : (stderr.trim() || 'archie-cc-run gave no result'), textError, unresolved: !over, wakeMs };
      }),

    /**
     * Open Anthropic's own sign-in (`claude auth login`, nothing else) on a terminal in the user's sandbox. It holds
     * the user's lock: no bot runs while the person types, and it waits for, or is refused by, a run that isn't over.
     * What is typed and printed passes through here and is never stored or logged.
     * @param {{ cols: number, rows: number, onOutput: (data: Uint8Array) => void, signal?: AbortSignal, maxMs?: number }} o
     * @returns {Promise<{ write: (text: string) => Promise<void>, resize: (size: {cols: number, rows: number}) => Promise<void>,
     *   close: () => void, done: Promise<{ exitCode: number|null, unresolved: boolean }> }>}  done: after every process of it
     *   is gone, or unresolved if that couldn't be confirmed
     */
    openLogin: (userId, { cols, rows, onOutput, signal, maxMs = 10 * 60_000 }) => new Promise((opened, failed) => {
      let finish;
      const done = new Promise((r) => { finish = r; });
      exclusive(userId, async (lease) => {
        signal?.throwIfAborted();
        const user = await loadUser(userId);
        needApproved(user.sandboxImageId);
        await claudeKey(userId); // throws while a key is still being removed
        const s = await wake(user);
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
        }).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', close); });
        return exitCode;
      }).then((exitCode) => finish({ exitCode, unresolved: false }),
        (err) => { failed(err); finish({ exitCode: null, unresolved: err instanceof UnresolvedRunError }); });
    }),

    /**
     * Ask Claude Code for a one-word reply, with no tools, to see whether the user's sign-in or key works.
     * @returns {Promise<{ ok: boolean, reason: string|null, detail: string|null }>}  see readCheck()
     */
    checkClaude: (userId) => exclusive(userId, async (lease) => {
      const user = await loadUser(userId);
      needApproved(user.sandboxImageId);
      const ownKey = !!await claudeKey(userId);
      return ask(userId, lease, await wake(user), ownKey);
    }),

    /**
     * Try a key that isn't the user's yet: put it into the egress policy, check it, and let `keep` decide from the
     * answer and save it. Unless that returns true, the policy from before is put back, without needing the store.
     * If this rejects, the policy may still hold the new key: call applyClaudeKey before Claude is used again.
     * @param {(check: { ok: boolean, reason: string|null, detail: string|null }) => Promise<boolean>} keep
     */
    tryClaudeKey: (userId, key, keep) => exclusive(userId, async (lease) => {
      const user = await loadUser(userId);
      needApproved(user.sandboxImageId);
      const before = await networkOf(userId, user.sandboxImageId);
      const s = await wake(user);
      let kept = false;
      try {
        await api.updateNetwork(s.id, networkWithKey(network, key));
        const check = await ask(userId, lease, s, true);
        kept = await keep(check);
        return check;
      } finally {
        if (!kept) await api.updateNetwork(s.id, before ?? {});
      }
    }),

    /** Put the user's current choice (own API key or not) into the sandbox's egress policy. No run is going on then. */
    applyClaudeKey: (userId) => exclusive(userId, async () => {
      const user = await loadUser(userId);
      const policy = await networkOf(userId, user.sandboxImageId);
      const s = await wake(user);
      await api.updateNetwork(s.id, policy ?? {});
    }),

    /** Pause the user's sandbox (memory kept). No-op unless it is running. */
    pauseUser: (userId) => exclusive(userId, async () => {
      const s = await ownedSandbox(await loadUser(userId));
      if (!s || s.status !== 'running') return s?.status ?? 'none';
      const after = await api.pauseSandbox(s.id);
      if (after?.status !== 'paused') throw new Error(`sandbox ${s.id} is ${after?.status} after a pause`);
      return after.status;
    }),

    /** Make sure the user's sandbox is running (resume, or cold start if it was stopped). */
    resumeUser: (userId) => exclusive(userId, async () => (await wake(await loadUser(userId))).status),

    /**
     * Delete everything provisioned for the user: the sandbox, every bot disk, the profile disk and the home
     * disk (by id, without reading it). Each record is cleared only after its resource is gone.
     */
    deleteUser: (userId) => exclusive(userId, async () => {
      const user = await loadUser(userId);
      const out = { sandbox: 'none', bots: {}, profile: 'none', home: 'none' };
      const s = await ownedSandbox(user);
      const bots = await store.listBotDisks(userId);
      await checkDisks(user, bots, { allowMissing: true });
      if (s) {
        await stop(s);
        out.sandbox = (await api.deleteSandbox(s.id)) ? 'deleted' : 'missing';
      } else if (user.sandboxId) out.sandbox = 'missing';
      if (user.sandboxId) await store.updateUser(userId, { sandboxId: null, sandboxImageId: null });
      for (const b of bots) {
        out.bots[b.id] = await deleteOwnedDisk(b.diskId, names.botDisk(b.id));
        await store.updateBot(b.id, { diskId: null });
      }
      if (user.profileDiskId) {
        out.profile = await deleteOwnedDisk(user.profileDiskId, names.profileDisk(userId));
        await store.updateUser(userId, { profileDiskId: null });
      }
      if (user.homeDiskId) {
        out.home = await deleteOwnedDisk(user.homeDiskId, names.homeDisk(userId));
        await store.updateUser(userId, { homeDiskId: null });
      }
      return out;
    }),
  };
}
