// The narrow slice of Archil that provisioning uses, over the official `disk` SDK. Everything else in this
// package talks to this shape only, so tests and the dry-run repro use src/fake-archil.js instead.
//
// Deliberately missing: listing disks (we never pick a target by listing; see provisioner.js), any serverless
// exec on a disk other than putFile's one fixed command (it mounts the disk outside the user's sandbox, and must
// never be used on a home disk), and disk tokens (Archil mounts disks into sandboxes itself). putFile is for the
// profile disk and a new bot's AGENTS.md; the provisioner never calls it with a home disk. It goes through exec on
// the control host, not Archil's S3 endpoint: an API key that is sent only to control.* (as Spindle's is) works.
//
// ArchilApi:
//   createDisk({ name, rootAttrs })            → { id, name }
//   getDisk(id)                                → { id, name } | null when it doesn't exist
//   deleteDisk(id)                             → true, or false when it didn't exist
//   putFile(id, key, text, { uid, gid, mode }) → writes one file on a disk outside the user's sandbox (exec)
//   createSandbox(spec)                        → SandboxInfo  (spec: name, imageId, vcpuCount, memSizeMiB, mounts,
//                                                labels, idleTtlSeconds, maxTtlSeconds, network)
//   getSandbox(id)                             → SandboxInfo | null
//   listSandboxesByLabels(labels)              → SandboxInfo[]   (only to *verify* cleanup, never to pick targets)
//   listAllSandboxIds(labels)                  → string[]        (all of them, or it throws: for showing that none is missed)
//   startSandbox(id, { mounts })               → SandboxInfo   (cold start; replaces mounts)
//   stopSandbox(id) / pauseSandbox(id) / resumeSandbox(id) → SandboxInfo
//   deleteSandbox(id)                          → true, or false when it didn't exist
//   run(id, argv, { user, cwd, env, timeoutSeconds }) → { output: AsyncIterable<{stream, data}>, wait(), kill() }
//   openTerminal(id, argv, { user, cwd, cols, rows, timeoutSeconds })
//                                              → the same, plus write(text) and resize({ cols, rows })
//   updateNetwork(id, network)                 → replaces a running sandbox's egress policy; kept across restarts
//   getNetwork(id)                             → the policy a running sandbox has now, as Archil tells it. It may hold keys: never log it
//   buildImage({ dockerfile, contextDir })     → { imageId, status, failureReason? }
// SandboxInfo: { id, name, status, labels, mounts: [{ diskId, path, readOnly }] }

import { saidNo, sending } from './locks.js';
import { shellQuote, fileWriteCommand, START_WITHIN_S } from './shell.js';

/**
 * Check that the user's lock is still ours right before every request that changes something, the SDK's own resends
 * included. The SDK has no hook for this, so it is put around the one object all its requests go through. That is
 * internal to it: the version is pinned, and one that works differently is refused here.
 */
function checkWrites(client) {
  const http = client._client;
  const wrap = (name, isWrite) => {
    const send = http?.[name];
    if (typeof send !== 'function') throw new Error("this version of Archil's SDK sends requests in a way that can't be checked");
    http[name] = async (...args) => {
      const change = sending.getStore();
      if (!change || !isWrite(args)) return send(...args);
      await change.check();
      let clear = false;
      try {
        const r = await send(...args);
        const { ok, status } = r.response ?? r;
        clear = ok || saidNo(status, r.error?.code);
        return r;
      } finally { if (!clear) change.unclear = true; }
    };
  };
  for (const name of ['POST', 'PUT', 'PATCH', 'DELETE']) wrap(name, () => true);
  wrap('raw', ([method]) => !['GET', 'HEAD'].includes(method));
}

/**
 * @param {{ apiKey?: string, region?: string, baseUrl?: string, client?: object }} opts
 *   apiKey/region default to ARCHIL_API_KEY / ARCHIL_REGION (the SDK reads them too). In Spindle the key
 *   is a placeholder and the real one is added at egress.
 */
export async function createArchilApi({ apiKey = process.env.ARCHIL_API_KEY, region = process.env.ARCHIL_REGION, baseUrl, client } = {}) {
  if (!client) {
    if (!apiKey) throw new Error('ARCHIL_API_KEY is not set');
    if (!region) throw new Error('ARCHIL_REGION is not set');
    const { Archil } = await import('disk');
    client = new Archil({ apiKey, region, ...(baseUrl ? { baseUrl } : {}) });
    checkWrites(client);
  }
  const info = (s) => ({
    id: s.id,
    name: s.name,
    status: s.status,
    labels: { ...(s.labels ?? {}) },
    mounts: (s.mounts ?? []).map((m) => ({ diskId: m.diskId, path: m.path, readOnly: !!m.readOnly })),
  });
  // The SDK takes `disk` in request mounts and returns `diskId` in responses.
  const request = (mounts) => mounts.map((m) => ({ disk: m.diskId, path: m.path, ...(m.readOnly ? { readOnly: true } : {}) }));
  const notFound = (err) => err?.status === 404;
  const sandbox = (id) => client.sandboxes.get(id);

  return {
    async createDisk({ name, rootAttrs }) {
      const { disk } = await client.disks.create({ name, rootAttrs });
      return { id: disk.id, name: disk.name };
    },
    async getDisk(id) {
      try {
        const d = await client.disks.get(id);
        return { id: d.id, name: d.name };
      } catch (err) {
        if (notFound(err)) return null;
        throw err;
      }
    },
    async deleteDisk(id) {
      try {
        await (await client.disks.get(id)).delete();
        return true;
      } catch (err) {
        if (notFound(err)) return false;
        throw err;
      }
    },
    async putFile(id, key, text, { uid, gid, mode } = {}) {
      const startBy = Math.floor(Date.now() / 1000) + START_WITHIN_S;
      const command = fileWriteCommand(key, text, { uid, gid, mode, startBy });
      let r;
      // Any failure from here on can leave the exec still waiting or running (the SDK reports one still running
      // after its own wait as a 409). It can't change anything after startBy + RUN_LIMIT_S, so marking the change
      // unclear keeps the user's lock for the grace period, which is longer than that.
      try { r = await (await client.disks.get(id)).exec(command); } catch (err) {
        const change = sending.getStore();
        if (change) change.unclear = true;
        throw err;
      }
      if (r.exitCode !== 0) throw new Error(`writing ${key} on disk ${id} exited ${r.exitCode}: ${String(r.stderr).slice(0, 300)}`);
    },
    async createSandbox(spec) {
      // Not waiting in the create call: if the start fails or the wait breaks, the caller still gets the id.
      const s = await client.sandboxes.create({ ...spec, ...(spec.mounts ? { mounts: request(spec.mounts) } : {}) }, { wait: false });
      let now = s;
      try {
        for (let i = 0; now.status === 'pending' && i < 300; i++) {
          await new Promise((r) => { setTimeout(r, 1000); });
          now = await sandbox(s.id);
        }
      } catch { /* still pending as far as we know; the caller records the id and checks the state */ }
      return info(now);
    },
    async getSandbox(id) {
      try {
        return info(await sandbox(id));
      } catch (err) {
        if (notFound(err)) return null;
        throw err;
      }
    },
    async listSandboxesByLabels(labels) {
      return (await client.sandboxes.list({ labels })).map(info);
    },
    async listAllSandboxIds(labels) {
      // Page by page ourselves: the SDK's list takes an answer without a list as empty, and one that points at itself as the end.
      const ids = [];
      const seen = new Set();
      for (let cursor; ;) {
        const { data } = await client.sandboxes._client.GET('/api/sandboxes', { params: { query: { label: Object.entries(labels).map(([k, v]) => `${k}=${v}`), limit: 100, cursor } } });
        const page = data?.success === true ? data.data?.sandboxes : null;
        if (!Array.isArray(page) || !page.every((s) => typeof s?.sandbox_id === 'string')) throw new Error("Archil's list of sandboxes is incomplete");
        ids.push(...page.map((s) => s.sandbox_id));
        cursor = data.nextCursor;
        if (cursor === undefined) return ids; // left out on the last page, and only there
        if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw new Error("Archil's list of sandboxes has no clear end");
        seen.add(cursor);
      }
    },
    async startSandbox(id, { mounts } = {}) {
      return info(await (await sandbox(id)).start(mounts ? { mounts: request(mounts) } : {}));
    },
    async stopSandbox(id) {
      return info(await (await sandbox(id)).stop());
    },
    async pauseSandbox(id) {
      return info(await (await sandbox(id)).pause());
    },
    async resumeSandbox(id) {
      return info(await (await sandbox(id)).resume());
    },
    async deleteSandbox(id) {
      try {
        await (await sandbox(id)).delete();
        return true;
      } catch (err) {
        if (notFound(err)) return false;
        throw err;
      }
    },
    /** input: all the process gets to read, for what must not be in its arguments. One that can't be given it whole is ended. */
    async run(id, argv, { user, cwd, env, timeoutSeconds, input } = {}) {
      const proc = await (await sandbox(id)).run(shellQuote(argv), { user, cwd, env, timeoutSeconds, collectOutput: false });
      if (input !== undefined) proc.sendInput(input).then(() => proc.closeStdin()).catch(() => proc.kill()).catch(() => {});
      return {
        output: proc.output,
        wait: async () => {
          const r = await proc.wait();
          return { status: r.status, exitCode: r.exitCode ?? null };
        },
        kill: () => proc.kill(),
      };
    },
    async openTerminal(id, argv, { user, cwd, cols, rows, timeoutSeconds } = {}) {
      const proc = await (await sandbox(id)).run(shellQuote(argv), { user, cwd, timeoutSeconds, terminal: { cols, rows }, collectOutput: false });
      return {
        output: proc.output,
        write: (text) => proc.sendInput(text),
        resize: (size) => proc.resize(size),
        wait: async () => {
          const r = await proc.wait();
          return { status: r.status, exitCode: r.exitCode ?? null };
        },
        kill: () => proc.kill(),
      };
    },
    async updateNetwork(id, network) {
      await (await sandbox(id)).updateNetwork(network);
    },
    async getNetwork(id) {
      return (await sandbox(id)).getNetwork();
    },
    async buildImage({ dockerfile, contextDir }) {
      const image = await client.images.build({ dockerfile, context: contextDir });
      return { imageId: image.imageId, status: image.status, failureReason: image.failureReason ?? null };
    },
  };
}
