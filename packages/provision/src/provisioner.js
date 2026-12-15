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
import { GUEST, RUN_USER, namesFor, assertId } from './names.js';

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
/** Same rule as runtime-cc's run ids, which also keeps them literal in the pgrep pattern below. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/**
 * Ends what is left of one run inside the sandbox: exits 0 only once no process of it exists. It matches the
 * runner (--run-id) and Claude Code (its prompt starts "archie-bot run <id>"), which has its own process group
 * and so survives a signal to the runner alone. The [r] keeps the pattern from matching this command itself.
 */
function endRunArgv(runId) {
  const pattern = `([-]-run-id|archie-bot [r]un) ${runId}([^A-Za-z0-9_-]|$)`;
  const script = [
    'gone() { pgrep -u "$2" -f -- "$1" >/dev/null; [ $? -eq 1 ]; }',
    'pkill -TERM -u "$2" -f -- "$1"; n=0',
    'while [ $n -lt 5 ]; do gone "$1" "$2" && exit 0; sleep 1; n=$((n+1)); done',
    'pkill -KILL -u "$2" -f -- "$1"; sleep 1; gone "$1" "$2"',
  ].join('\n');
  return ['sh', '-c', script, 'sh', pattern, RUN_USER.name];
}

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
 * @param {{ graceMs?: number, retryMs?: number, callMs?: number }} [o.settle]  how a run whose connection broke is
 *   confirmed over: attempts of at most callMs, retryMs apart, until its time limit + graceMs
 */
export function createProvisioner({
  api, store, imageId, names = namesFor(), sandbox = {}, network = DEFAULT_NETWORK, runnerBin = 'archie-cc-run', labels = {}, settle = {},
}) {
  if (!api || !store) throw new TypeError('api and store are required');
  if (!imageId) throw new TypeError('imageId is required (build it with buildSandboxImage)');
  const shape = { ...DEFAULT_SANDBOX, ...sandbox };
  const { graceMs, retryMs, callMs } = { graceMs: RESULT_GRACE_S * 1000, retryMs: 5000, callMs: 20_000, ...settle };
  const locks = new Map();
  const lock = (userId) => {
    if (!locks.has(userId)) locks.set(userId, new RwLock());
    return locks.get(userId);
  };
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

  /** The sandbox must be running with exactly these mounts. */
  function assertUp(s, mounts) {
    if (s?.status !== 'running') throw new Error(`sandbox ${s?.id} is ${s?.status}, expected running`);
    const key = (list) => list.map((m) => `${m.path} ${m.diskId} ${m.readOnly ? 'ro' : 'rw'}`).sort().join('\n');
    if (key(s.mounts) !== key(mounts)) {
      throw new Error(`sandbox ${s.id} doesn't have the expected mounts; call addBot or provisionUser again to remount`);
    }
    return s;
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
    const s = await api.getSandbox(user.sandboxId);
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
    if (s.status === 'paused') return assertUp(await api.resumeSandbox(s.id), mounts);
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

  /**
   * Wait until nothing of this run is left in the sandbox, so the lock isn't released under a live process:
   * end it and have that confirmed, or see the sandbox down. If neither can be confirmed, hold until the
   * run's own time limit has passed (the runner kills Claude Code at maxMs, and Archil ends the exec after).
   */
  async function confirmEnded(sandboxId, runId, deadline) {
    for (;;) {
      try {
        const s = await within(callMs, api.getSandbox(sandboxId));
        if (!s || DOWN.has(s.status)) return;
        if (s.status === 'running') {
          const p = await within(callMs, api.run(sandboxId, endRunArgv(runId), { user: RUN_USER.name, timeoutSeconds: 15 }));
          const { exitCode } = await within(callMs, (async () => {
            for await (const chunk of p.output) void chunk;
            return p.wait();
          })());
          if (exitCode === 0) return;
        }
      } catch { /* still unreachable: try again until the deadline */ }
      const left = deadline - Date.now();
      if (left <= 0) return;
      await wait(Math.min(retryMs, left));
    }
  }

  return {
    names,
    mountsFor,

    /** Create (or finish creating) the user's home and profile disks and sandbox. Safe to call again. */
    provisionUser: (userId) => lock(userId).write(async () => {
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
          ...(network ? { network } : {}),
        });
        // Recorded before its state is checked, so a failed one can be retried or deleted.
        await store.updateUser(userId, { sandboxId: s.id });
        assertUp(s, mounts);
      } else if (DOWN.has(s.status)) {
        await restart(s, mounts);
      } else if (s.status === 'running') {
        try { assertUp(s, mounts); } catch { await restart(s, mounts); }
      }
      return { homeDiskId: user.homeDiskId, profileDiskId: user.profileDiskId, sandboxId: s.id };
    }),

    /**
     * Write one file under the profile disk's profile/ folder, from trusted code outside the sandbox (bots have
     * the profile read-only). `file` is a plain file name such as "index.md".
     */
    seedProfile: (userId, file, text) => lock(userId).write(async () => {
      if (!/^[a-z0-9][a-z0-9_-]{0,63}\.md$/.test(file)) throw new TypeError(`bad profile file name: ${JSON.stringify(file)}`);
      const user = await loadUser(userId);
      if (!user.profileDiskId) throw new Error(`user ${userId} has no profile disk yet`);
      const d = await api.getDisk(user.profileDiskId);
      if (d?.name !== names.profileDisk(userId)) throw new OwnershipError(`disk ${user.profileDiskId} isn't ${names.profileDisk(userId)}; not writing`);
      await api.putFile(d.id, `profile/${file}`, text, { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 });
    }),

    /** Create the bot's disk and mount it into the user's sandbox (a stop + cold start). */
    addBot: (userId, botId) => lock(userId).write(async () => {
      const bot = await loadBot(userId, botId);
      if (bot.deleted) throw new Error(`bot ${botId} is deleted`);
      const user = await loadUser(userId);
      const s = await ownedSandbox(user);
      if (!s) throw new Error(`user ${userId} has no sandbox; call provisionUser first`);
      await checkDisks(user, await store.listBotDisks(userId));
      const diskId = bot.diskId
        ?? await createDisk(names.botDisk(botId), (id) => store.updateBot(botId, { diskId: id }));
      await restart(s, mountsFor(user, await store.listBotDisks(userId)));
      return { diskId, path: names.botPath(botId) };
    }),

    /** Unmount the bot's disk (stop + cold start) and delete it. */
    removeBot: (userId, botId) => lock(userId).write(async () => {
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
     * The lock is held until the run's processes are gone, also when onText throws or the connection breaks.
     * onText isn't awaited; its first error is returned as textError and the run carries on.
     * @returns {Promise<{ result: object|null, exitCode: number|null, runnerError: string|null, textError: Error|null, wakeMs: number }>}
     */
    runBot: (userId, botId, { event, runId = randomUUID(), resumeSessionId, maxTurns, maxMs = 10 * 60_000, claudeBin, onText } = {}) =>
      lock(userId).read(async () => {
        const bot = await loadBot(userId, botId);
        if (bot.deleted || !bot.diskId) throw new Error(`bot ${botId} has no disk`);
        if (!event || typeof event !== 'object') throw new TypeError('event must be an object');
        if (!RUN_ID_RE.test(runId)) throw new TypeError(`bad run id: ${JSON.stringify(runId)}`);
        const user = await loadUser(userId);
        const t0 = Date.now();
        const s = await wakeOnce(user);
        const wakeMs = Date.now() - t0;
        const botDir = names.botPath(botId);
        const argv = [runnerBin, '--bot-dir', botDir, '--user-dir', GUEST.user, '--home-dir', GUEST.home,
          '--event', JSON.stringify(event), '--max-ms', String(maxMs), '--run-id', runId];
        if (resumeSessionId) argv.push('--resume', resumeSessionId);
        if (maxTurns) argv.push('--max-turns', String(maxTurns));
        if (claudeBin) argv.push('--claude', claudeBin);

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
        const deadline = Date.now() + maxMs + graceMs;
        try {
          const proc = await api.run(s.id, argv, {
            user: RUN_USER.name, cwd: botDir, timeoutSeconds: Math.ceil(maxMs / 1000) + RESULT_GRACE_S,
          });
          for await (const { stream, data } of proc.output) {
            if (stream === 'stderr') { stderr = (stderr + errDec.decode(data, { stream: true })).slice(-STDERR_KEEP); continue; }
            pending += dec.decode(data, { stream: true });
            let i;
            while ((i = pending.indexOf('\n')) >= 0) { take(pending.slice(0, i)); pending = pending.slice(i + 1); }
          }
          take(pending);
          ({ exitCode } = await proc.wait());
        } catch (err) {
          // Even a refused start is checked: the request may have gone through before the error.
          await confirmEnded(s.id, runId, deadline);
          if (!result) throw err;
        }
        return { result, exitCode, runnerError: result ? null : (stderr.trim() || 'archie-cc-run gave no result'), textError, wakeMs };
      }),

    /** Pause the user's sandbox (memory kept). No-op unless it is running. */
    pauseUser: (userId) => lock(userId).write(async () => {
      const s = await ownedSandbox(await loadUser(userId));
      if (!s || s.status !== 'running') return s?.status ?? 'none';
      const after = await api.pauseSandbox(s.id);
      if (after?.status !== 'paused') throw new Error(`sandbox ${s.id} is ${after?.status} after a pause`);
      return after.status;
    }),

    /** Make sure the user's sandbox is running (resume, or cold start if it was stopped). */
    resumeUser: (userId) => lock(userId).write(async () => (await wake(await loadUser(userId))).status),

    /**
     * Delete everything provisioned for the user: the sandbox, every bot disk, the profile disk and the home
     * disk (by id, without reading it). Each record is cleared only after its resource is gone.
     */
    deleteUser: (userId) => lock(userId).write(async () => {
      const user = await loadUser(userId);
      const out = { sandbox: 'none', bots: {}, profile: 'none', home: 'none' };
      const s = await ownedSandbox(user);
      const bots = await store.listBotDisks(userId);
      await checkDisks(user, bots, { allowMissing: true });
      if (s) {
        await stop(s);
        out.sandbox = (await api.deleteSandbox(s.id)) ? 'deleted' : 'missing';
      } else if (user.sandboxId) out.sandbox = 'missing';
      if (user.sandboxId) await store.updateUser(userId, { sandboxId: null });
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

/** Readers (runs) share; a writer (mount changes, pause, delete) waits for them and runs alone. In-process only. */
class RwLock {
  #readers = 0;
  #writer = false;
  #queue = [];
  read(fn) { return this.#acquire(false).then(() => this.#run(fn, false)); }
  write(fn) { return this.#acquire(true).then(() => this.#run(fn, true)); }
  async #run(fn, w) {
    try { return await fn(); } finally {
      if (w) this.#writer = false; else this.#readers--;
      this.#drain();
    }
  }
  #acquire(w) {
    return new Promise((resolve) => { this.#queue.push({ w, resolve }); this.#drain(); });
  }
  #drain() {
    while (this.#queue.length) {
      const next = this.#queue[0];
      if (next.w ? (this.#writer || this.#readers) : this.#writer) return;
      this.#queue.shift();
      if (next.w) this.#writer = true; else this.#readers++;
      next.resolve();
      if (next.w) return;
    }
  }
}
