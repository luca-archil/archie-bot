// Provisioning for one deployment: per-user home + profile disks, one disk per bot, and one sandbox per user
// that mounts them and runs `archie-cc-run` for each bot.
//
// Ownership guards (the plan's "Spindle's ownership guards"):
//   - Every disk and sandbox we create is recorded in the store as soon as Archil returns its id.
//   - We only stop, remount or delete resources whose ids we recorded; nothing is ever picked by listing.
//   - Before deleting, the recorded id is checked against Archil: a disk must carry the name we gave it, and a
//     sandbox our name and labels. A mismatch stops the operation (OwnershipError) and deletes nothing.
//   - The home disk (the user's Claude login) is only ever mounted by that user's sandbox, at GUEST.home:
//     mountsFor() is the one place that puts it in a mount list, and this package has no other way to mount
//     a disk. Deleting a user deletes the home disk by id without reading it.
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
 */
export function createProvisioner({
  api, store, imageId, names = namesFor(), sandbox = {}, network = DEFAULT_NETWORK, runnerBin = 'archie-cc-run', labels = {},
}) {
  if (!api || !store) throw new TypeError('api and store are required');
  if (!imageId) throw new TypeError('imageId is required (build it with buildSandboxImage)');
  const shape = { ...DEFAULT_SANDBOX, ...sandbox };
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
      { diskId: user.profileDiskId, path: GUEST.user },
      ...bots.map((b) => ({ diskId: b.diskId, path: names.botPath(b.id) })),
    ];
  }

  async function ensureDisk(recordedId, name, record) {
    if (recordedId) {
      const d = await api.getDisk(recordedId);
      if (!d) throw new Error(`recorded disk ${recordedId} (${name}) no longer exists in Archil`);
      if (d.name !== name) throw new OwnershipError(`recorded disk ${recordedId} is named ${d.name}, expected ${name}`);
      return recordedId;
    }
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
    if (s.status === 'running') return s;
    if (s.status === 'paused') return api.resumeSandbox(s.id);
    if (s.status === 'stopped' || s.status === 'failed') return api.startSandbox(s.id);
    throw new Error(`sandbox ${s.id} is ${s.status}; try again shortly`);
  }
  /** Concurrent runs of one user share a single wake-up. */
  function wakeOnce(user) {
    if (!waking.has(user.id)) {
      waking.set(user.id, wake(user).finally(() => waking.delete(user.id)));
    }
    return waking.get(user.id);
  }

  /** Stop and cold-start the sandbox with the current bot list (Archil changes mounts only that way). */
  async function remount(user) {
    const s = await ownedSandbox(user);
    if (!s) return null;
    const bots = await store.listBotDisks(user.id);
    if (s.status !== 'stopped') await api.stopSandbox(s.id);
    return api.startSandbox(s.id, { mounts: mountsFor(user, bots) });
  }

  return {
    names,
    mountsFor,

    /** Create (or finish creating) the user's home and profile disks and sandbox. Safe to call again. */
    provisionUser: (userId) => lock(userId).write(async () => {
      let user = await loadUser(userId);
      await ensureDisk(user.homeDiskId, names.homeDisk(userId), (id) => store.updateUser(userId, { homeDiskId: id }));
      user = await loadUser(userId);
      await ensureDisk(user.profileDiskId, names.profileDisk(userId), (id) => store.updateUser(userId, { profileDiskId: id }));
      user = await loadUser(userId);
      let s = await ownedSandbox(user);
      if (!s) {
        s = await api.createSandbox({
          name: names.sandbox(userId),
          imageId,
          vcpuCount: shape.vcpuCount,
          memSizeMiB: shape.memSizeMiB,
          idleTtlSeconds: shape.idleTtlSeconds,
          ...(shape.maxTtlSeconds ? { maxTtlSeconds: shape.maxTtlSeconds } : {}),
          onTimeout: 'pause',
          mounts: mountsFor(user, await store.listBotDisks(userId)),
          labels: { ...labels, ...names.sandboxLabels(userId) },
          ...(network ? { network } : {}),
        });
        await store.updateUser(userId, { sandboxId: s.id });
      }
      return { homeDiskId: user.homeDiskId, profileDiskId: user.profileDiskId, sandboxId: s.id };
    }),

    /** Create the bot's disk and mount it into the user's sandbox (a stop + cold start). */
    addBot: (userId, botId) => lock(userId).write(async () => {
      const bot = await loadBot(userId, botId);
      if (bot.deleted) throw new Error(`bot ${botId} is deleted`);
      const diskId = await ensureDisk(bot.diskId, names.botDisk(botId), (id) => store.updateBot(botId, { diskId: id }));
      await remount(await loadUser(userId));
      return { diskId, path: names.botPath(botId) };
    }),

    /** Unmount the bot's disk (stop + cold start) and delete it. */
    removeBot: (userId, botId) => lock(userId).write(async () => {
      const bot = await loadBot(userId, botId);
      if (!bot.diskId) return { disk: 'none' };
      const user = await loadUser(userId);
      const s = await ownedSandbox(user);
      if (s) {
        const bots = (await store.listBotDisks(userId)).filter((b) => b.id !== botId);
        if (s.status !== 'stopped') await api.stopSandbox(s.id);
        await api.startSandbox(s.id, { mounts: mountsFor(user, bots) });
      }
      const disk = await deleteOwnedDisk(bot.diskId, names.botDisk(botId));
      await store.updateBot(botId, { diskId: null });
      return { disk };
    }),

    /**
     * Run one event for one bot: wake the sandbox, exec archie-cc-run as the run user, stream its text.
     * Runs of different bots of one user may overlap; add/remove/pause/delete wait for them.
     * @returns {Promise<{ result: object|null, exitCode: number|null, runnerError: string|null, wakeMs: number }>}
     */
    runBot: (userId, botId, { event, runId, resumeSessionId, maxTurns, maxMs = 10 * 60_000, claudeBin, onText } = {}) =>
      lock(userId).read(async () => {
        const bot = await loadBot(userId, botId);
        if (bot.deleted || !bot.diskId) throw new Error(`bot ${botId} has no disk`);
        if (!event || typeof event !== 'object') throw new TypeError('event must be an object');
        const user = await loadUser(userId);
        const t0 = Date.now();
        const s = await wakeOnce(user);
        const wakeMs = Date.now() - t0;
        const botDir = names.botPath(botId);
        const argv = [runnerBin, '--bot-dir', botDir, '--user-dir', GUEST.user, '--home-dir', GUEST.home,
          '--event', JSON.stringify(event), '--max-ms', String(maxMs)];
        if (runId) argv.push('--run-id', runId);
        if (resumeSessionId) argv.push('--resume', resumeSessionId);
        if (maxTurns) argv.push('--max-turns', String(maxTurns));
        if (claudeBin) argv.push('--claude', claudeBin);

        const proc = await api.run(s.id, argv, {
          user: RUN_USER.name, cwd: botDir, timeoutSeconds: Math.ceil(maxMs / 1000) + RESULT_GRACE_S,
        });
        let result = null;
        let pending = '';
        let stderr = '';
        const dec = new TextDecoder();
        const take = (line) => {
          if (!line.trim()) return;
          let msg;
          try { msg = JSON.parse(line); } catch { return; }
          if (msg?.type === 'text' && typeof msg.text === 'string') onText?.(msg.text);
          else if (msg?.type === 'result') { result = { ...msg }; delete result.type; }
        };
        for await (const { stream, data } of proc.output) {
          const chunk = typeof data === 'string' ? data : dec.decode(data, { stream: true });
          if (stream === 'stderr') { stderr = (stderr + chunk).slice(-STDERR_KEEP); continue; }
          pending += chunk;
          let i;
          while ((i = pending.indexOf('\n')) >= 0) { take(pending.slice(0, i)); pending = pending.slice(i + 1); }
        }
        take(pending);
        const { exitCode } = await proc.wait();
        return { result, exitCode, runnerError: result ? null : (stderr.trim() || 'archie-cc-run gave no result'), wakeMs };
      }),

    /** Pause the user's sandbox (memory kept). No-op unless it is running. */
    pauseUser: (userId) => lock(userId).write(async () => {
      const s = await ownedSandbox(await loadUser(userId));
      if (!s || s.status !== 'running') return s?.status ?? 'none';
      return (await api.pauseSandbox(s.id)).status;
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
      if (s) {
        if (s.status !== 'stopped' && s.status !== 'failed') await api.stopSandbox(s.id);
        out.sandbox = (await api.deleteSandbox(s.id)) ? 'deleted' : 'missing';
      } else if (user.sandboxId) out.sandbox = 'missing';
      if (user.sandboxId) await store.updateUser(userId, { sandboxId: null });
      for (const b of await store.listBotDisks(userId)) {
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
