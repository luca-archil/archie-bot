// What the archil-guard*.test.js files share: a fake Archil holding other people's disks and sandboxes, with the guard in front.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createArchilApi, fileWriteCommand, RUN_USER } from '../src/index.js';
import { inventory, openJournal, startGuard } from '../scripts/lib/archil-guard.mjs';
import { planNames } from '../scripts/shared-account.mjs';
import { startFakeArchil } from './fake-archil-http.mjs';

export const SETTLE = { settle: { waitMs: 40, retryMs: 10, callMs: 20 } };

export async function world(t, { intercept, cleanupOnly, run3 = false, run3C = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'archie-guard-'));
  const hook = { fn: intercept };
  const up = await startFakeArchil({ intercept: (r) => hook.fn?.(r) });
  const others = [];
  for (let i = 0; i < 5; i++) others.push(await up.fake.createDisk({ name: `tenant-${i}` }));
  const theirs = await up.fake.createSandbox({ name: 'tenant-app', mounts: [{ diskId: others[0].id, path: '/data' }] });
  const stopped = await up.fake.createSandbox({ name: 'tenant-old', mounts: [] });
  await up.fake.stopSandbox(stopped.id);
  const plan = run3 || run3C ? { runId: 'ab'.repeat(8), region: 'aws-us-west-2', run3: [randomUUID(), randomUUID(), randomUUID(), randomUUID(), ...(run3C ? [randomUUID()] : [])] }
    : { runId: 'ab'.repeat(8), region: 'aws-us-west-2', gate: [randomUUID(), randomUUID(), randomUUID()], repro: [randomUUID(), randomUUID(), randomUUID()] };
  const names = planNames(plan);
  const before = await inventory({ target: up.url, apiKey: 'real-key' });
  const journalFile = path.join(dir, 'journal.jsonl');
  const journal = openJournal(journalFile);
  const guard = await startGuard({ target: up.url, apiKey: 'real-key', journal, plan: names, before, cleanupOnly, ...(run3 ? { execLimit: 1 } : {}) });
  const api = await createArchilApi({ apiKey: 'guarded', region: plan.region, baseUrl: guard.url });
  up.requests.length = 0;
  up.fake.calls.length = 0;
  t.after(async () => {
    await guard.close(); await up.close(); journal.close();
    await rm(dir, { recursive: true, force: true });
  });
  const writes = () => up.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);
  const contextDir = path.join(dir, 'context');
  await mkdir(contextDir);
  await writeFile(path.join(contextDir, 'archie-run'), guard.imageNonce);
  const dockerfile = `FROM x\nLABEL archie.run=${guard.imageNonce}\n`;
  const image = () => api.buildImage({ dockerfile, contextDir });
  return { up, hook, others, theirs, stopped, plan, names, before, journal, journalFile, guard, api, writes, image, dockerfile, contextDir, dir };
}
export const soon = () => Math.floor(Date.now() / 1000) + 30;
export const profileWrite = (more = {}) => fileWriteCommand('profile/index.md', '- name: Sam\n', { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600, startBy: soon(), ...more });
export const startByOf = (command) => Number(/-le (\d+) \]/.exec(command)?.[1]);
export const raw = (guard, method, p, body) => fetch(guard.url + p, { method, body: body === undefined ? undefined : JSON.stringify(body) });

export const isBuild = ({ method, path: p }) => method === 'POST' && p === '/api/images';
export const isImageRead = ({ method, path: p }) => method === 'GET' && p.startsWith('/api/images/');
export const builds = (w) => w.up.requests.filter(isBuild);

export const HEADERS = (upload_headers) => ({ path: p, body }) => (p !== '/api/images/contexts' ? null : { status: 200, json: { success: true,
  data: { present: false, upload_url: 'http://127.0.0.1:1/u?X-Amz-Signature=secret-signature', upload_headers: upload_headers(body.size_bytes) } } });
