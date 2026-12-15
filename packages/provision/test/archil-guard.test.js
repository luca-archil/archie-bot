// The guard for runs on a shared Archil account, with the real SDK in front and a fake Archil holding other
// people's disks and sandboxes behind it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createArchilApi, createProvisioner, createMemoryStore, namesFor } from '../src/index.js';
import { inventory, openJournal, startGuard } from '../scripts/lib/archil-guard.mjs';
import { planNames, cleanupJournal, compare } from '../scripts/shared-account.mjs';
import { startFakeArchil } from './fake-archil-http.mjs';

const SETTLE = { settle: { waitMs: 40, retryMs: 10, callMs: 20 } };

async function world(t, { intercept, cleanupOnly } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'archie-guard-'));
  const hook = { fn: intercept };
  const up = await startFakeArchil({ intercept: (r) => hook.fn?.(r) });
  const others = [];
  for (let i = 0; i < 5; i++) others.push(await up.fake.createDisk({ name: `tenant-${i}` }));
  const theirs = await up.fake.createSandbox({ name: 'tenant-app', mounts: [{ diskId: others[0].id, path: '/data' }] });
  const stopped = await up.fake.createSandbox({ name: 'tenant-old', mounts: [] });
  await up.fake.stopSandbox(stopped.id);
  const plan = { runId: 'ab'.repeat(8), region: 'aws-us-west-2', gate: [randomUUID(), randomUUID(), randomUUID()], repro: [randomUUID(), randomUUID(), randomUUID()] };
  const names = planNames(plan);
  const before = await inventory({ target: up.url, apiKey: 'real-key' });
  const journalFile = path.join(dir, 'journal.jsonl');
  const journal = openJournal(journalFile);
  const guard = await startGuard({ target: up.url, s3Target: up.url, apiKey: 'real-key', journal, plan: names, before, cleanupOnly });
  process.env.ARCHIL_S3_BASE_URL = guard.s3Url;
  const api = await createArchilApi({ apiKey: 'guarded', region: plan.region, baseUrl: guard.url });
  up.requests.length = 0;
  up.fake.calls.length = 0;
  t.after(async () => {
    delete process.env.ARCHIL_S3_BASE_URL;
    await guard.close(); await up.close(); journal.close();
    await rm(dir, { recursive: true, force: true });
  });
  const writes = () => up.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`);
  const image = () => api.buildImage({ dockerfile: `FROM x\nLABEL archie.run=${plan.runId}\n` });
  return { up, hook, others, theirs, stopped, plan, names, before, journal, journalFile, guard, api, writes, image };
}
const raw = (guard, method, p, body) => fetch(guard.url + p, { method, body: body === undefined ? undefined : JSON.stringify(body) });

test('guard: a full provision, remount, pause and delete touches only what it created, and the key stays in the guard', async (t) => {
  const w = await world(t);
  const [user, ...bots] = w.plan.gate;
  const snapshot = JSON.stringify([w.others.map((d) => w.up.fake.disks.get(d.id)), w.up.fake.sandboxes.get(w.theirs.id), w.up.fake.sandboxes.get(w.stopped.id)]);
  const { imageId } = await w.image();
  const store = createMemoryStore();
  store.addUser(user);
  for (const b of bots) store.addBot(b, user);
  const prov = createProvisioner({ api: w.api, store, imageId, names: namesFor('archie-gate'), ...SETTLE });
  await prov.provisionUser(user);
  await prov.seedProfile(user, 'index.md', '- name: Sam\n');
  for (const b of bots) await prov.addBot(user, b);
  assert.equal(await prov.pauseUser(user), 'paused');
  await prov.resumeUser(user);
  // Every id was saved before anything used it.
  const saved = (await readFile(w.journalFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.op === 'created');
  assert.deepEqual(saved.map((e) => e.name).sort(), [...w.names.disks.slice(0, 4), w.names.sandboxes[0], `archie-image-${w.plan.runId}`].sort());
  await prov.deleteUser(user);
  assert.deepEqual(w.journal.open(), []);
  assert.deepEqual(w.guard.refused, []);

  const ours = new Set(saved.map((e) => e.id));
  for (const r of w.up.requests.filter((x) => x.method !== 'GET')) {
    const id = /^\/(?:api\/(?:disks|sandboxes)\/)?((?:dsk-|[0-9a-f]{8}-)[^/]+)/.exec(r.path)?.[1];
    assert.ok(id ? ours.has(id) : ['/api/disks', '/api/sandboxes', '/api/images'].includes(r.path), `${r.method} ${r.path}`);
    assert.equal(r.auth, 'Bearer real-key');
  }
  const put = w.up.requests.find((r) => r.method === 'PUT');
  assert.deepEqual([put.headers['x-archil-uid'], put.headers['x-archil-gid'], put.headers['x-archil-mode']], ['1001', '1001', '600']);
  const after = await inventory({ target: w.up.url, apiKey: 'real-key' });
  assert.deepEqual([after.disks, after.sandboxes], [w.before.disks, w.before.sandboxes]);
  assert.equal(after.disks.length, 5, 'all pages');
  assert.deepEqual(compare(w.before, after, w.journal), { oursLeft: [], othersGone: [], othersNew: [] });
  assert.equal(JSON.stringify([w.others.map((d) => w.up.fake.disks.get(d.id)), w.up.fake.sandboxes.get(w.theirs.id), w.up.fake.sandboxes.get(w.stopped.id)]), snapshot);
  assert.ok(!(await readFile(w.journalFile, 'utf8')).includes('real-key'));
});

test('guard: every change, exec, pause and delete of something that already existed is refused before it reaches Archil', async (t) => {
  const w = await world(t);
  const [disk, s] = [w.others[1].id, w.theirs.id];
  const { imageId } = await w.image();
  const n = w.writes().length;
  for (const [what, op] of Object.entries({
    deleteDisk: () => w.api.deleteDisk(disk),
    putFile: () => w.api.putFile(disk, 'profile/index.md', 'x'),
    deleteSandbox: () => w.api.deleteSandbox(w.stopped.id),
    stop: () => w.api.stopSandbox(s),
    pause: () => w.api.pauseSandbox(s),
    resume: () => w.api.resumeSandbox(s),
    start: () => w.api.startSandbox(w.stopped.id, { mounts: [] }),
    exec: () => w.api.run(s, ['true'], {}),
    'mounting their disk': () => w.api.createSandbox({ name: w.names.sandboxes[0], imageId, mounts: [{ diskId: disk, path: '/x' }] }),
  })) {
    const before = w.guard.refused.length;
    await assert.rejects(op(), undefined, what);
    const why = w.guard.refused.slice(before); // the SDK hides the reason for a file write
    assert.ok(why.length > 0 && why.every((x) => /was not created by this run/.test(x)), `${what}: ${why}`);
  }
  // Even a journal that wrongly lists an existing disk doesn't open it.
  w.journal.add({ op: 'created', kind: 'disk', id: disk, name: 'tenant-1' });
  await assert.rejects(w.api.deleteDisk(disk), /existed before this run/);
  assert.deepEqual(w.writes().slice(n), []);
  assert.equal(w.up.fake.disks.size, 5);
});

test('guard: an existing name is never adopted, even if it appears after the check', async (t) => {
  const w = await world(t);
  const name = w.names.disks[0];
  const theirs = await w.up.fake.createDisk({ name });
  await assert.rejects(w.api.createDisk({ name }), /already exists; not adopting/);
  assert.deepEqual(w.writes(), []);
  await assert.rejects(w.api.createDisk({ name: w.names.disks[1] }), /stopped/, 'and nothing more is created');

  // Hidden from the lookup, so only Archil's 200 (instead of 201) gives it away.
  const w2 = await world(t);
  const raced = await w2.up.fake.createDisk({ name: w2.names.disks[0] });
  let lookups = 0;
  w2.hook.fn = ({ method, path: p }) => (method === 'GET' && p === '/api/disks' && ++lookups ? { status: 200, json: { success: true, data: [] } } : null);
  await w2.api.createDisk({ name: w2.names.disks[0] }).catch(() => {});
  assert.equal(lookups, 1);
  assert.equal(w2.journal.has('disk', raced.id), false);
  await assert.rejects(w2.api.deleteDisk(raced.id), /not created by this run/);
  assert.match(w2.guard.halted().why, /already existed; not ours/);
  assert.ok(w.up.fake.disks.has(theirs.id) && w2.up.fake.disks.has(raced.id));
});

test('guard: a create with no clear answer stops every further write, deletes included', async (t) => {
  for (const answer of ['hang-up', { status: 504, json: { success: false, error: 'timeout' } }, { status: 201, json: { success: true, data: {} } }]) {
    const w = await world(t);
    const first = await w.api.createDisk({ name: w.names.disks[0] });
    w.hook.fn = ({ method, path: p }) => (method === 'POST' && p === '/api/disks' ? answer : null);
    await assert.rejects(w.api.createDisk({ name: w.names.disks[1] }));
    w.hook.fn = null;
    assert.equal(w.guard.halted().level, 'unclear');
    assert.equal(w.writes().filter((x) => x === 'POST /api/disks').length, 2, 'not sent again');
    await assert.rejects(w.api.deleteDisk(first.id), /stopped/);
    await assert.rejects(w.api.createDisk({ name: w.names.disks[2] }), /stopped/);
    assert.deepEqual(w.journal.entries.filter((e) => e.op === 'unclear').map((e) => e.name), [w.names.disks[1]]);
  }
});

test('guard: a refused network policy stops the run; what was created can still be deleted', async (t) => {
  const w = await world(t);
  const { imageId } = await w.image();
  const [user] = w.plan.gate;
  const store = createMemoryStore();
  store.addUser(user);
  w.hook.fn = ({ method, path: p }) => (method === 'POST' && p === '/api/sandboxes'
    ? { status: 403, json: { success: false, error: 'plan', code: 'sandbox_network_plan_required' } } : null);
  const prov = createProvisioner({ api: w.api, store, imageId, names: namesFor('archie-gate'), ...SETTLE });
  await assert.rejects(prov.provisionUser(user));
  assert.deepEqual([w.guard.halted().level, /sandbox_network_plan_required/.test(w.guard.halted().why)], ['refused', true]);
  await assert.rejects(prov.provisionUser(user), /stopped/, 'no second try');
  await prov.deleteUser(user);
  assert.deepEqual(w.journal.open(), []);
  // And the guard itself refuses a sandbox with another policy, or none.
  const w2 = await world(t);
  const img = await w2.image();
  const loose = createProvisioner({ api: w2.api, store: (() => { const s = createMemoryStore(); s.addUser(w2.plan.gate[0]); return s; })(),
    imageId: img.imageId, names: namesFor('archie-gate'), network: { egress: { default: 'allow' } }, ...SETTLE });
  await assert.rejects(loose.provisionUser(w2.plan.gate[0]), /network policy is not the production one/);
  assert.ok(!w2.writes().includes('POST /api/sandboxes'));
});

test('guard: names outside the plan, extra settings and account-wide calls have no way through', async (t) => {
  const w = await world(t);
  await assert.rejects(w.api.createDisk({ name: 'archie-gate-h-other' }), /not in the plan/);
  await assert.rejects(w.api.buildImage({ dockerfile: 'FROM x\n' }), /doesn't carry this run's id/);
  const disk = (await w.api.createDisk({ name: w.names.disks[0] })).id;
  await assert.rejects(w.api.createDisk({ name: w.names.disks[0] }), /already requested once/);
  const n = w.writes().length;
  for (const [method, p, body] of [
    ['POST', '/api/disks', { name: w.names.disks[1], mounts: [{ type: 's3' }] }], ['POST', '/api/tokens', {}], ['DELETE', '/api/tokens/t1'],
    ['POST', `/api/disks/${disk}/users`, {}], ['PUT', `/api/disks/${disk}/allowed-ips`, {}], ['POST', `/api/disks/${disk}/share`, {}],
    ['POST', `/api/disks/${disk}/exec`, {}], ['POST', '/api/exec', {}], ['POST', '/api/billing/subscription', {}],
    ['PUT', `/api/sandboxes/${w.theirs.id}/network`, {}], ['POST', `/api/sandboxes/${w.theirs.id}/fork`, {}],
    ['DELETE', '/api/disks'], ['DELETE', '/api/sandboxes'], ['DELETE', `/api/disks/${disk}?force=true`],
    ['DELETE', `/api/disks/${disk}/../${w.others[0].id}`], ['DELETE', `/api/disks/${disk}%2F..%2F${w.others[0].id}`],
    ['PUT', `/s3/${disk}/../${w.others[0].id}/profile/index.md`, {}], ['PUT', '/upload/1', {}], ['PATCH', `/api/disks/${disk}`, {}],
  ]) assert.equal((await raw(w.guard, method, p, body)).status, 403, `${method} ${p}`);
  assert.deepEqual(w.writes().slice(n), []);
});

test('cleanup deletes only what the journal lists, checks names first, and can create nothing', async (t) => {
  const w = await world(t);
  const { imageId } = await w.image();
  const [user] = w.plan.gate;
  const store = createMemoryStore();
  store.addUser(user);
  await createProvisioner({ api: w.api, store, imageId, names: namesFor('archie-gate'), ...SETTLE }).provisionUser(user);
  w.journal.add({ op: 'intent', kind: 'disk', name: w.names.disks[2] }); // the process died here
  const reread = openJournal(w.journalFile);
  t.after(() => reread.close());
  assert.equal(reread.open().length, 3);
  assert.deepEqual(reread.pending().map((e) => e.name), [w.names.disks[2]]);
  const guard = await startGuard({ target: w.up.url, s3Target: '', apiKey: 'real-key', journal: reread, plan: w.names, before: w.before, cleanupOnly: true });
  t.after(() => guard.close());
  const api = await createArchilApi({ apiKey: 'guarded', region: 'aws-us-west-2', baseUrl: guard.url });
  await assert.rejects(api.createDisk({ name: w.names.disks[3] }), /cleanup only/);
  await assert.rejects(api.run((await store.getUser(user)).sandboxId, ['true'], {}), /cleanup only/);
  const d = w.up.fake.disks.get((await store.getUser(user)).homeDiskId);
  d.name = 'renamed';
  await assert.rejects(cleanupJournal(api, reread, () => {}), /is named renamed/);
  assert.ok(w.up.fake.disks.has(d.id));
  d.name = w.names.disks[0];
  await cleanupJournal(api, reread, () => {});
  const after = await inventory({ target: w.up.url, apiKey: 'real-key' });
  assert.deepEqual([after.disks, after.sandboxes], [w.before.disks, w.before.sandboxes]);
});

test('the gate and repro scripts refuse to reach Archil without the guard', () => {
  for (const s of ['sandbox-gate.mjs', 'provision-repro.mjs']) {
    const r = spawnSync(process.execPath, [new URL(`../scripts/${s}`, import.meta.url).pathname], {
      encoding: 'utf8', env: { PATH: process.env.PATH, ARCHIL_API_KEY: 'k', ARCHIL_REGION: 'aws-us-west-2' },
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /run it through shared-account\.mjs/);
  }
});
