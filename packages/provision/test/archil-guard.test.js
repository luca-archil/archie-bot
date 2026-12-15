// The guard for runs on a shared Archil account, with the real SDK in front and a fake Archil holding other
// people's disks and sandboxes behind it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createArchilApi, createProvisioner, createMemoryStore, namesFor } from '../src/index.js';
import { inventory, openJournal, startGuard } from '../scripts/lib/archil-guard.mjs';
import { claimRun, cleanupRun, compare, loadRun, planNames, startJournal } from '../scripts/shared-account.mjs';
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
  const contextDir = path.join(dir, 'context');
  await mkdir(contextDir);
  await writeFile(path.join(contextDir, 'archie-run'), guard.imageNonce);
  const dockerfile = `FROM x\nLABEL archie.run=${guard.imageNonce}\n`;
  const image = () => api.buildImage({ dockerfile, contextDir });
  return { up, hook, others, theirs, stopped, plan, names, before, journal, journalFile, guard, api, writes, image, dockerfile, contextDir, dir };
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
  assert.deepEqual(saved.map((e) => e.name).sort(), [...w.names.disks.slice(0, 4), w.names.sandboxes[0], `archie-image-${w.guard.imageNonce}`].sort());
  await prov.deleteUser(user);
  assert.deepEqual(w.journal.open(), []);
  assert.deepEqual(w.guard.refused, []);

  const ours = new Set(saved.map((e) => e.id));
  const upload = w.up.requests.find((r) => r.path === '/signed-upload');
  assert.deepEqual([upload.auth, upload.headers['x-amz-meta-a']], [undefined, 'b'], 'no key to the upload address, only its own headers');
  for (const r of w.up.requests.filter((x) => x.method !== 'GET' && x !== upload)) {
    const id = /^\/(?:api\/(?:disks|sandboxes)\/)?((?:dsk-|[0-9a-f]{8}-)[^/]+)/.exec(r.path)?.[1];
    assert.ok(id ? ours.has(id) : ['/api/disks', '/api/sandboxes', '/api/images', '/api/images/contexts'].includes(r.path), `${r.method} ${r.path}`);
    assert.equal(r.auth, 'Bearer real-key');
  }
  const put = w.up.requests.find((r) => r.path.endsWith('/profile/index.md'));
  assert.deepEqual([put.headers['x-archil-uid'], put.headers['x-archil-gid'], put.headers['x-archil-mode']], ['1001', '1001', '600']);
  const after = await inventory({ target: w.up.url, apiKey: 'real-key' });
  assert.deepEqual([after.disks, after.sandboxes], [w.before.disks, w.before.sandboxes]);
  assert.equal(after.disks.length, 5, 'all pages');
  assert.deepEqual(compare(w.before, after, w.journal), { oursLeft: [], othersGone: [], othersNew: [], othersStatusChanged: [] });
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

// What Archil might answer to a create that says nothing certain about what now exists.
const UNCLEAR = (status, idField, id) => ({
  'empty body': { status, raw: '' },
  'not JSON': { status, raw: '<html>gateway</html>' },
  'cut-off JSON': { status, raw: `{"success":true,"data":{"${idField}":"${id}"` },
  'JSON null': { status, raw: 'null' },
  'an array': { status, raw: '[]' },
  'no data': { status, json: { success: true } },
  'null data': { status, json: { success: true, data: null } },
  'data is a string': { status, json: { success: true, data: id } },
  'data is a list': { status, json: { success: true, data: [{ [idField]: id }] } },
  'no id': { status, json: { success: true, data: { name: 'x' } } },
  'id of the wrong type': { status, json: { success: true, data: { [idField]: { id } } } },
  'id of the wrong form': { status, json: { success: true, data: { [idField]: '../other' } } },
  'no success flag': { status, json: { data: { [idField]: id } } },
  'success false': { status, json: { success: false, data: { [idField]: id } } },
  'another success status': { status: 206, json: { success: true, data: { [idField]: id } } },
  'a server error with an id': { status: 500, json: { success: true, data: { [idField]: id } } },
});

for (const [kind, { path: route, status, idField, id }] of Object.entries({
  disk: { path: '/api/disks', status: 201, idField: 'diskId', id: 'dsk-00000000000000aa' },
  sandbox: { path: '/api/sandboxes', status: 202, idField: 'sandbox_id', id: '019d158e-7100-7000-8000-0123456789ab' },
  image: { path: '/api/images', status: 202, idField: 'image_id', id: 'ab'.repeat(32) },
})) {
  test(`guard: an empty or malformed answer to a ${kind} create is unclear, halts every write, and authorises no id`, async (t) => {
    for (const [what, answer] of Object.entries(UNCLEAR(status, idField, id))) {
      const w = await world(t);
      const ours = await w.api.createDisk({ name: w.names.disks[0] });
      const imageId = kind === 'sandbox' ? (await w.image()).imageId : null;
      const creates = () => w.writes().filter((x) => x === `POST ${route}`).length;
      const earlier = creates();
      w.hook.fn = ({ method, path: p }) => (method === 'POST' && p === route ? answer : null);
      const network = (await import('../src/index.js')).DEFAULT_NETWORK;
      const err = await {
        disk: () => w.api.createDisk({ name: w.names.disks[1] }),
        sandbox: () => w.api.createSandbox({ name: w.names.sandboxes[0], imageId, mounts: [{ diskId: ours.id, path: '/a' }], network }),
        image: () => w.image(),
      }[kind]().then(() => null, (e) => e);
      w.hook.fn = null;
      assert.ok(err, `${what}: the caller gets an error`);
      assert.equal(creates() - earlier, 1, `${what}: not sent again`);
      assert.equal(w.guard.halted()?.level, 'unclear', what);
      assert.deepEqual(w.journal.pending(), [], `${what}: the request has a recorded outcome`);
      assert.deepEqual(w.journal.entries.filter((e) => e.op === 'unclear').map((e) => e.kind), [kind], what);
      assert.equal(w.journal.has(kind, id), false, what);

      // Nothing is written any more: not with the uncertain id, not to what is ours, and no new creates.
      const n = w.writes().length;
      const start = { mounts: [{ disk_id: ours.id, path: '/a', read_only: false }] };
      for (const [method, p, body] of [
        ['DELETE', `/api/disks/${id}`], ['DELETE', `/api/sandboxes/${id}`], ['PUT', `/s3/${id}/profile/index.md`, {}],
        ['POST', `/api/sandboxes/${id}/stop`], ['POST', `/api/sandboxes/${id}/pause`], ['POST', `/api/sandboxes/${id}/resume`],
        ['POST', `/api/sandboxes/${id}/connections`], ['POST', `/api/sandboxes/${id}/start`, start],
        ['POST', '/api/sandboxes', { name: w.names.sandboxes[1], image_id: id, mounts: [], network }],
        ['POST', '/api/images', { dockerfile: w.dockerfile }], ['POST', '/api/images/contexts', { sha256: 'a', size_bytes: 1 }],
        ['DELETE', `/api/disks/${ours.id}`], ['POST', '/api/disks', { name: w.names.disks[2] }],
      ]) assert.equal((await raw(w.guard, method, p, body)).status, 403, `${what}: ${method} ${p}`);
      assert.deepEqual(w.writes().slice(n), [], what);

      // The id isn't authorised on its own account either, in a later guard that isn't halted.
      const later = await startGuard({ target: w.up.url, s3Target: w.up.url, apiKey: 'real-key', journal: w.journal, plan: w.names, before: w.before });
      t.after(() => later.close());
      for (const [method, p] of [['DELETE', `/api/disks/${id}`], ['DELETE', `/api/sandboxes/${id}`], ['POST', `/api/sandboxes/${id}/stop`]]) {
        assert.match((await (await raw(later, method, p)).json()).error, /was not created by this run/, `${what}: ${method} ${p}`);
      }
      assert.deepEqual(w.writes().slice(n), [], what);
    }
  });
}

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
  await assert.rejects(w.api.buildImage({ dockerfile: 'FROM x\n' }), /doesn't carry this run's random value/);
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
    ['PUT', `/s3/${disk}/../${w.others[0].id}/profile/index.md`, {}], ['PUT', '/upload', {}], ['PATCH', `/api/disks/${disk}`, {}],
  ]) assert.equal((await raw(w.guard, method, p, body)).status, 403, `${method} ${p}`);
  assert.deepEqual(w.writes().slice(n), []);
});

test('guard: an image that already exists is never adopted, rebuilt twice or used (Reviewer repro 1)', async (t) => {
  // Archil answers 202 for an image that is ready, failed, has an earlier build, is old, or has no usable date.
  const old = new Date(Date.now() - 3_600_000).toISOString();
  const now = new Date().toISOString();
  for (const data of [{ status: 'ready', created_at: now }, { status: 'failed', created_at: now }, { status: 'building', digest: 'sha256:x', created_at: now },
    { status: 'building', created_at: old }, { status: 'building' }]) {
    const w = await world(t);
    const { imageId } = await w.up.fake.buildImage({ dockerfile: 'FROM theirs' });
    w.hook.fn = ({ method, path: p }) => (method === 'POST' && p === '/api/images' ? { status: 202, json: { success: true, data: { image_id: imageId, ...data } } } : null);
    await w.image().catch(() => {});
    assert.equal(w.journal.has('image', imageId), false, JSON.stringify(data));
    assert.match(w.guard.halted().why, /not ours/);
    await assert.rejects(w.api.createSandbox({ name: w.names.sandboxes[0], imageId, mounts: [] }), /stopped/);
    assert.equal(w.writes().filter((x) => x === 'POST /api/images').length, 1, 'not sent again');
  }
  // The value that makes the build new is the guard's own: another run's, or the plan's, sends nothing.
  const w = await world(t);
  const other = await world(t);
  assert.notEqual(w.guard.imageNonce, other.guard.imageNonce);
  assert.match(w.guard.imageNonce, /^[0-9a-f]{64}$/);
  for (const v of [other.guard.imageNonce, w.plan.runId]) await assert.rejects(w.api.buildImage({ dockerfile: `FROM x\nLABEL archie.run=${v}\n` }), /random value/);
  await assert.rejects(w.api.buildImage({ dockerfile: w.dockerfile }), /build context isn't the one/);
  assert.deepEqual(w.writes(), []);
  // A context Archil already holds, or no clear answer about it, stops before any build.
  for (const answer of [{ status: 200, json: { success: true, data: { present: true } } }, { status: 504, json: {} }, 'hang-up']) {
    const c = await world(t);
    c.hook.fn = ({ path: p }) => (p === '/api/images/contexts' ? answer : null);
    await assert.rejects(c.image());
    assert.ok(c.guard.halted());
    assert.deepEqual(c.writes(), ['POST /api/images/contexts']);
  }
});

test('guard: only one build per run; the SDK may repeat it only for the image this run made', async (t) => {
  const w = await world(t);
  const { imageId } = await w.image();
  const digest = createHash('sha256').update('x').digest('hex');
  assert.equal((await raw(w.guard, 'POST', '/api/images', { dockerfile: `FROM y\nLABEL archie.run=${w.guard.imageNonce}\n`, context: `sha256:${digest}` })).status, 403);
  assert.equal((await raw(w.guard, 'POST', '/api/images/contexts', { sha256: digest, size_bytes: 1 })).status, 403);
  const body = w.up.requests.find((r) => r.path === '/api/images').body;
  assert.equal((await raw(w.guard, 'POST', '/api/images', body)).status, 202, 'the identical request');
  w.hook.fn = ({ method, path: p }) => (method === 'POST' && p === '/api/images' ? { status: 202, json: { success: true, data: { image_id: 'f'.repeat(64) } } } : null);
  await raw(w.guard, 'POST', '/api/images', body);
  assert.equal(w.guard.halted().level, 'unclear', 'another id for the same build');
  assert.equal(w.journal.has('image', 'f'.repeat(64)), false);
  assert.ok(w.journal.has('image', imageId));
});

test('guard: two requests at once for one name send one create', async (t) => {
  const w = await world(t);
  const rs = await Promise.all([1, 2, 3].map(() => raw(w.guard, 'POST', '/api/disks', { name: w.names.disks[0] })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 403, 403]);
  assert.deepEqual(w.writes(), ['POST /api/disks']);
});

test('guard: our sandbox is not started, resumed or entered if it mounts or is named something else now', async (t) => {
  const w = await world(t);
  const { imageId } = await w.image();
  const disk = await w.api.createDisk({ name: w.names.disks[0] });
  const { DEFAULT_NETWORK } = await import('../src/index.js');
  const s = await w.api.createSandbox({ name: w.names.sandboxes[0], imageId, mounts: [{ diskId: disk.id, path: '/a' }], network: DEFAULT_NETWORK });
  const live = w.up.fake.sandboxes.get(s.id);
  const n = w.writes().length;
  const refusedAll = async (why) => {
    for (const op of ['resume', 'connections']) assert.match((await (await raw(w.guard, 'POST', `/api/sandboxes/${s.id}/${op}`)).json()).error, why);
    const r = await raw(w.guard, 'POST', `/api/sandboxes/${s.id}/start`, { mounts: [{ disk_id: disk.id, path: '/a', read_only: false }] });
    assert.match((await r.json()).error, why);
  };
  live.mounts.push({ diskId: w.others[0].id, path: '/theirs', readOnly: false });
  await refusedAll(/not created by this run/);
  live.mounts.pop();
  live.name = 'renamed';
  await refusedAll(/could not be checked/);
  live.name = w.names.sandboxes[0];
  for (const b of [undefined, {}, { mounts: [] }]) assert.match((await (await raw(w.guard, 'POST', `/api/sandboxes/${s.id}/start`, b)).json()).error, /must list its mounts/);
  assert.match((await (await raw(w.guard, 'PUT', `/s3/${disk.id}/profile/index.md`, {})).json()).error, /not a profile disk/);
  assert.deepEqual(w.writes().slice(n), []);
});

for (const op of ['start', 'resume', 'connections']) {
  const label = op === 'connections' ? 'an exec token' : op;
  test(`guard: ${label} is refused without mount information, or with a disk that isn't ours attached`, async (t) => {
    const w = await world(t);
    const { imageId } = await w.image();
    const disk = await w.api.createDisk({ name: w.names.disks[0] });
    const { DEFAULT_NETWORK } = await import('../src/index.js');
    const s = await w.api.createSandbox({ name: w.names.sandboxes[0], imageId, mounts: [{ diskId: disk.id, path: '/a' }], network: DEFAULT_NETWORK });
    const ours = { disk_id: disk.id, path: '/a', read_only: false };
    const theirs = { disk_id: w.others[0].id, path: '/theirs', read_only: false };
    if (op !== 'connections') w.up.fake.forceStatus(s.id, op === 'start' ? 'stopped' : 'paused');
    const live = { sandbox_id: s.id, name: w.names.sandboxes[0], status: 'running', labels: {} };
    const ask = (mounts = [ours]) => raw(w.guard, 'POST', `/api/sandboxes/${s.id}/${op}`, op === 'start' ? { mounts } : undefined);
    const reads = { fn: null };
    w.hook.fn = ({ method, path: p }) => (method === 'GET' && p === `/api/sandboxes/${s.id}` ? reads.fn?.() : null);
    const n = w.writes().length;
    const answer = (data) => ({ status: 200, json: { success: true, data } });
    for (const [what, reply, why] of [
      ['mounts missing', answer(live), /no mount information/],
      ['mounts null', answer({ ...live, mounts: null }), /no mount information/],
      ['mounts not a list', answer({ ...live, mounts: { 0: ours } }), /no mount information/],
      ['a mount without a disk', answer({ ...live, mounts: [{ path: '/a' }] }), /not created by this run/],
      ['an empty mount', answer({ ...live, mounts: [null] }), /not created by this run/],
      ['their disk', answer({ ...live, mounts: [theirs] }), /not created by this run/],
      ['their disk next to ours', answer({ ...live, mounts: [ours, theirs] }), /not created by this run/],
      ['another sandbox', answer({ ...live, sandbox_id: w.theirs.id, mounts: [ours] }), /could not be checked/],
      ['no data', answer(null), /could not be checked/],
      ['empty answer', { status: 200, raw: '' }, /could not be checked/],
      ['server error', { status: 500, json: { success: false } }, /could not be checked/],
      ['not found', { status: 404, json: { success: false } }, /could not be checked/],
      ['no answer', 'hang-up', /no answer from Archil/],
    ]) {
      reads.fn = () => reply;
      const r = await ask();
      const body = await r.text();
      assert.equal(r.status, 403, what);
      assert.match(JSON.parse(body).error, why, what);
      assert.ok(!body.includes('token'), what);
    }
    reads.fn = null;
    if (op === 'start') assert.match((await (await ask([ours, theirs])).json()).error, /not created by this run/, 'their disk in the request');
    assert.deepEqual(w.writes().slice(n), [], 'nothing was sent');
    // Control: with a good answer the same request goes through.
    const ok = await ask();
    assert.equal(ok.status, 200);
    if (op === 'connections') assert.equal((await ok.json()).data.token, 't');
    assert.deepEqual(w.writes().slice(n), [`POST /api/sandboxes/${s.id}/${op}`]);
  });
}

const bound = (over = {}) => ({ planSha256: 'a'.repeat(64), commit: 'b'.repeat(40), region: 'aws-us-west-2', runId: 'ab'.repeat(8), ...over });
const fileSha = async (f) => createHash('sha256').update(await readFile(f)).digest('hex');
/** A run that made a home disk, a profile disk and a sandbox and then died while asking for another disk. */
async function diedMidRun(t) {
  const w = await world(t);
  const run = path.join(w.dir, 'run-x');
  await mkdir(run);
  const journal = startJournal(run, bound(), w.before);
  const guard = await startGuard({ target: w.up.url, s3Target: w.up.url, apiKey: 'real-key', journal, plan: w.names, before: w.before });
  t.after(() => guard.close());
  await writeFile(path.join(w.contextDir, 'archie-run'), guard.imageNonce);
  const api = await createArchilApi({ apiKey: 'guarded', region: w.plan.region, baseUrl: guard.url });
  const { imageId } = await api.buildImage({ dockerfile: `FROM x\nLABEL archie.run=${guard.imageNonce}\n`, contextDir: w.contextDir });
  const store = createMemoryStore();
  store.addUser(w.plan.gate[0]);
  await createProvisioner({ api, store, imageId, names: namesFor('archie-gate'), ...SETTLE }).provisionUser(w.plan.gate[0]);
  journal.add({ op: 'intent', kind: 'disk', name: w.names.disks[2] });
  journal.close();
  const journalFile = path.join(run, 'journal.jsonl');
  const clean = async (over = {}) => cleanupRun({ dir: run, binding: bound(), names: w.names, journalSha256: await fileSha(journalFile),
    target: w.up.url, apiKey: 'real-key', say: () => {}, ...over });
  w.up.requests.length = 0;
  return { ...w, run, journalFile, clean, user: await store.getUser(w.plan.gate[0]) };
}

test('cleanup deletes only what this run made, checks every name first, and can create nothing', async (t) => {
  const w = await diedMidRun(t);
  const d = w.up.fake.disks.get(w.user.profileDiskId);
  const name = d.name;
  d.name = 'renamed';
  await assert.rejects(w.clean(), /is named renamed/);
  assert.deepEqual(w.writes(), []);
  d.name = name;
  const { journal } = await w.clean();
  assert.deepEqual(journal.pending().map((e) => e.name), [w.names.disks[2]], 'reported, not guessed at');
  const after = await inventory({ target: w.up.url, apiKey: 'real-key' });
  assert.deepEqual([after.disks, after.sandboxes], [w.before.disks, w.before.sandboxes]);
  const guard = await startGuard({ target: w.up.url, s3Target: '', apiKey: 'real-key', journal, plan: w.names, before: w.before, cleanupOnly: true });
  t.after(() => guard.close());
  const api = await createArchilApi({ apiKey: 'guarded', region: 'aws-us-west-2', baseUrl: guard.url });
  await assert.rejects(api.createDisk({ name: w.names.disks[3] }), /cleanup only/);
  for (const op of ['connections', 'start', 'resume']) {
    assert.match((await (await raw(guard, 'POST', `/api/sandboxes/${w.user.sandboxId}/${op}`)).json()).error, /cleanup only/);
  }
});

test('cleanup refuses records from another plan, commit, region, folder, inventory or account (Reviewer repro 2)', async (t) => {
  const w = await diedMidRun(t);
  // Reviewer's case: a genuine journal and inventory, used with a different plan.
  const other = { runId: 'cd'.repeat(8), gate: [1, 2, 3].map(() => randomUUID()), repro: [1, 2, 3].map(() => randomUUID()) };
  await assert.rejects(w.clean({ names: planNames(other), binding: bound({ runId: other.runId, planSha256: 'c'.repeat(64) }) }), /planSha256 is/);
  await assert.rejects(w.clean({ names: planNames(other) }), /is not in the plan/, 'even if the header matched');
  await assert.rejects(w.clean({ binding: bound({ commit: 'd'.repeat(40) }) }), /commit is/);
  await assert.rejects(w.clean({ binding: bound({ region: 'aws-us-east-1' }) }), /region is/);
  await assert.rejects(w.clean({ binding: { planSha256: undefined } }), /planSha256 is/);
  await assert.rejects(w.clean({ journalSha256: 'e'.repeat(64) }), /not the reviewed one/);
  await assert.rejects(w.clean({ journalSha256: undefined }), /not the reviewed one/);
  const copy = path.join(w.dir, 'run-copy');
  await cp(w.run, copy, { recursive: true });
  await assert.rejects(w.clean({ dir: copy }), /it was written in/);
  const invFile = path.join(w.run, 'inventory-before.json');
  const inv = await readFile(invFile, 'utf8');
  await writeFile(invFile, JSON.stringify({ ...w.before, disks: [] }));
  await assert.rejects(w.clean(), /inventory is not the one/);
  await writeFile(invFile, inv);
  // Lines added to the journal later: something outside the plan, existing before, or never requested.
  const text = await readFile(w.journalFile, 'utf8');
  for (const [entry, why] of [[{ id: w.others[0].id, name: 'tenant-0' }, /not in the plan/], [{ id: w.others[0].id, name: w.names.disks[2] }, /existed before/],
    [{ id: 'dsk-0000000000000001', name: w.names.disks[3] }, /no create request/], [{ id: 'dsk-0000000000000001', name: w.names.disks[0] }, /listed twice/]]) {
    await writeFile(w.journalFile, text + JSON.stringify({ op: 'created', kind: 'disk', ...entry }) + '\n');
    await assert.rejects(w.clean(), why);
  }
  await writeFile(w.journalFile, text.split('\n').slice(1).join('\n'));
  await assert.rejects(w.clean(), /no single run header/);
  await writeFile(w.journalFile, text);
  const elsewhere = await startFakeArchil();
  t.after(() => elsewhere.close());
  await elsewhere.fake.createDisk({ name: 'someone' });
  await assert.rejects(w.clean({ target: elsewhere.url }), /different account/);
  assert.deepEqual(elsewhere.requests.filter((r) => r.method !== 'GET'), []);
  assert.deepEqual(w.writes(), [], 'none of these changed anything');
  assert.equal(loadRun(w.run, bound(), w.names, await fileSha(w.journalFile)).journal.open().length, 3, 'the real records still load');
});

test('a plan runs once: its folder is claimed atomically', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'archie-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const planFile = path.join(dir, 'plan.json');
  await writeFile(planFile, '{}');
  const plan = { runId: 'ab'.repeat(8) };
  const run = claimRun(planFile, plan);
  assert.throws(() => claimRun(planFile, plan), /already used/);
  startJournal(run, bound(), { disks: [], sandboxes: [] }).close();
  assert.throws(() => startJournal(run, bound(), { disks: [], sandboxes: [] }), /EEXIST/);
});

test('inventory records every sandbox status, and a change in someone else\'s is flagged', async (t) => {
  const w = await world(t);
  assert.deepEqual(w.before.sandboxes.map((s) => [s.name, s.status]), [['tenant-app', 'running'], ['tenant-old', 'stopped']]);
  w.up.fake.forceStatus(w.theirs.id, 'paused');
  const diff = compare(w.before, await inventory({ target: w.up.url, apiKey: 'real-key' }), w.journal);
  assert.deepEqual(diff.othersStatusChanged, [{ id: w.theirs.id, name: 'tenant-app', from: 'running', to: 'paused' }]);
  assert.deepEqual(w.writes(), []);
});

test('the gate and repro scripts refuse to reach Archil without the guard', () => {
  for (const s of ['sandbox-gate.mjs', 'provision-repro.mjs']) {
    const r = spawnSync(process.execPath, [new URL(`../scripts/${s}`, import.meta.url).pathname], {
      encoding: 'utf8', env: { PATH: process.env.PATH, ARCHIL_API_KEY: 'k', ARCHIL_REGION: 'aws-us-west-2', ARCHIE_SANDBOX_IMAGE_ID: 'i', ARCHIE_IDS: 'a,b,c',
        ARCHIE_GUARD_URL: 'https://control.example.com' },
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /run it through shared-account\.mjs/);
  }
});
