// The guard for runs on a shared Archil account, with the real SDK in front and a fake Archil holding other
// people's disks and sandboxes behind it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createArchilApi, createProvisioner, createMemoryStore, fileWriteCommand, namesFor, GUEST, RUN_USER, DEFAULT_NETWORK, GATE_ALLOWED, GATE_DENIED, GATE_PROBES } from '../src/index.js';
import { REPO_ROOT } from '../src/image.js';
import { causeOf, fileInArchive, imageSource, inventory, openJournal, startGuard } from '../scripts/lib/archil-guard.mjs';
import { claimRun, cleanupRun, compare, loadRun, planNames, runPlan, startJournal, run3Evidence, run3MapFaults, RUN3_OUTCOMES, RUN3_COVERED } from '../scripts/shared-account.mjs';
import { checkedArgv, uncheckedArgv, MOUNTS_REFUSED } from '../scripts/lib/mount-check.mjs';
import { startFakeArchil } from './fake-archil-http.mjs';

const SETTLE = { settle: { waitMs: 40, retryMs: 10, callMs: 20 } };

async function world(t, { intercept, cleanupOnly, run3 = false, run3C = false } = {}) {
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
const soon = () => Math.floor(Date.now() / 1000) + 30;
const profileWrite = (more = {}) => fileWriteCommand('profile/index.md', '- name: Sam\n', { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600, startBy: soon(), ...more });
const startByOf = (command) => Number(/-le (\d+) \]/.exec(command)?.[1]);
const raw = (guard, method, p, body) => fetch(guard.url + p, { method, body: body === undefined ? undefined : JSON.stringify(body) });

test('guard: a full provision, remount, pause and stop touches only what it created, and the key stays in the guard', async (t) => {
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
  await w.api.stopSandbox((await store.getUser(user)).sandboxId);
  assert.equal(w.journal.open().length, 5);
  assert.deepEqual(w.guard.refused, []);

  const ours = new Set(saved.map((e) => e.id));
  const upload = w.up.requests.find((r) => r.path === '/signed-upload');
  assert.deepEqual([upload.auth, upload.headers['x-amz-checksum-sha256']], [undefined, 'secret-checksum'], 'no key to the upload address, only its own headers');
  for (const r of w.up.requests.filter((x) => x.method !== 'GET' && x !== upload)) {
    const id = /^\/(?:api\/(?:disks|sandboxes)\/)?((?:dsk-|[0-9a-f]{8}-)[^/]+)/.exec(r.path)?.[1];
    assert.ok(id ? ours.has(id) : ['/api/disks', '/api/sandboxes', '/api/images', '/api/images/contexts'].includes(r.path), `${r.method} ${r.path}`);
    assert.equal(r.auth, 'Bearer real-key');
  }
  const put = w.up.requests.filter((r) => r.path.endsWith('/exec'));
  assert.deepEqual(put.map((r) => r.body), [{ command: fileWriteCommand('profile/index.md', '- name: Sam\n', { uid: 1001, gid: 1001, mode: 0o600, startBy: startByOf(put[0]?.body?.command) }) }], 'one exec, the profile write');
  assert.ok(w.up.fake.calls.some(([op, , key, attrs]) => op === 'putFile' && key === 'profile/index.md' && attrs.mode === 0o600));
  const after = await inventory({ target: w.up.url, apiKey: 'real-key' });
  assert.equal(after.disks.length, 9, 'all pages');
  const diff = compare(w.before, after, w.journal);
  assert.equal(diff.oursLeft.length, 5);
  assert.deepEqual([diff.othersGone, diff.othersNew, diff.othersStatusChanged], [[], [], []]);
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
    putFile: () => w.api.putFile(disk, 'profile/index.md', 'x', { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 }),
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
  'an empty 4xx': { status: 429, raw: '' },
  'a 4xx that is not JSON': { status: 403, raw: '<html>denied</html>' },
  'a cut-off 4xx': { status: 409, raw: '{"success":false,"error":"na' },
  'a 4xx with no error text': { status: 400, json: { success: false } },
  'a 4xx with an error that is not text': { status: 400, json: { success: false, error: { a: 1 } } },
  'a 4xx without the success flag': { status: 400, json: { error: 'no' } },
  'a 4xx that says success': { status: 400, json: { success: true, error: 'no' } },
  'a 4xx list': { status: 400, json: [{ success: false, error: 'no' }] },
  'a 4xx with a list for its code': { status: 403, json: { success: false, error: 'no', code: ['plan'] } },
  'a 4xx with null for its code': { status: 403, json: { success: false, error: 'no', code: null } },
  'an empty 200': { status: 200, raw: '' },
  'a 200 with a list for its id': { status: 200, json: { success: true, data: { [idField]: [id] } } },
  'a 200 with a list for its data': { status: 200, json: { success: true, data: [{ [idField]: id }] } },
  'a server error with an id': { status: 500, json: { success: true, data: { [idField]: id } } },
});

for (const [kind, { path: route, status, idField, id }] of Object.entries({
  disk: { path: '/api/disks', status: 201, idField: 'diskId', id: 'dsk-00000000000000aa' },
  sandbox: { path: '/api/sandboxes', status: 202, idField: 'sandbox_id', id: '019d158e-7100-7000-8000-0123456789ab' },
  image: { path: '/api/images', status: 202, idField: 'image_id', id: 'ab'.repeat(32) },
})) {
  test(`guard: an empty or malformed answer to a ${kind} create is unclear, halts every write, and authorises no id`, async (t) => {
    await Promise.all(Object.entries(UNCLEAR(status, idField, id)).map(async ([what, answer]) => {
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
        ['DELETE', `/api/disks/${id}`], ['DELETE', `/api/sandboxes/${id}`], ['POST', `/api/disks/${id}/exec`, { command: profileWrite() }],
        ['POST', `/api/sandboxes/${id}/stop`], ['POST', `/api/sandboxes/${id}/pause`], ['POST', `/api/sandboxes/${id}/resume`],
        ['POST', `/api/sandboxes/${id}/connections`], ['POST', `/api/sandboxes/${id}/start`, start],
        ['POST', '/api/sandboxes', { name: w.names.sandboxes[1], image_id: id, mounts: [], network }],
        ['POST', '/api/images', { dockerfile: w.dockerfile }], ['POST', '/api/images/contexts', { sha256: 'a', size_bytes: 1 }],
        ['DELETE', `/api/disks/${ours.id}`], ['POST', '/api/disks', { name: w.names.disks[2] }],
      ]) assert.equal((await raw(w.guard, method, p, body)).status, 403, `${what}: ${method} ${p}`);
      assert.deepEqual(w.writes().slice(n), [], what);

      // The id isn't authorised on its own account either, in a later guard that isn't halted.
      const later = await startGuard({ target: w.up.url, apiKey: 'real-key', journal: w.journal, plan: w.names, before: w.before });
      t.after(() => later.close());
      for (const [method, p] of [['DELETE', `/api/disks/${id}`], ['DELETE', `/api/sandboxes/${id}`], ['POST', `/api/sandboxes/${id}/stop`]]) {
        assert.match((await (await raw(later, method, p)).json()).error, /was not created by this run/, `${what}: ${method} ${p}`);
      }
      assert.deepEqual(w.writes().slice(n), [], what);
    }));
  });
}

test('guard: a refused network policy stops the run and retains recorded disks', async (t) => {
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
  assert.deepEqual(w.journal.open().map(({ kind }) => kind), ['disk', 'disk']);
  assert.ok(!w.writes().some((x) => x.startsWith('DELETE ')));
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
    ['POST', `/api/disks/${disk}/../${w.others[0].id}/exec`, { command: profileWrite() }], ['POST', `/api/disks/${w.others[0].id}/exec`, { command: profileWrite() }],
    ['GET', '/api/exec/x1'], ['PUT', `/s3/${disk}/profile/index.md`, {}], ['PUT', '/upload', {}], ['PATCH', `/api/disks/${disk}`, {}],
  ]) assert.equal((await raw(w.guard, method, p, body)).status, 403, `${method} ${p}`);
  assert.deepEqual(w.writes().slice(n), []);
});

test('guard: on its own profile disk, exec runs only the exact small profile write, and is polled only by its own id', async (t) => {
  let later = false;
  const w = await world(t, { intercept: (r) => (later && r.method === 'POST' && r.path.endsWith('/exec')
    ? { status: 202, json: { success: true, data: { execId: 'x-ours', status: 'running' } } } : null) });
  const disk = (await w.api.createDisk({ name: w.names.disks[1] })).id; // the gate's profile disk
  const n = w.writes().length;
  const attrs = { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o600 };
  const PROFILE_WRITE = profileWrite();
  const now = Math.floor(Date.now() / 1000);
  for (const body of [
    {}, { command: 'true' }, { command: PROFILE_WRITE, baseImage: 'evil:latest' }, { command: PROFILE_WRITE, network: {} },
    { command: `${PROFILE_WRITE}\ncat /mnt/archil/profile/index.md` }, { command: `true; ${PROFILE_WRITE}` },
    { command: fileWriteCommand('profile/other.md', 'x', { ...attrs, startBy: soon() }) }, { command: fileWriteCommand('AGENTS.md', 'x', { ...attrs, startBy: soon() }) },
    { command: fileWriteCommand('profile/index.md', 'x', { ...attrs, mode: 0o644, startBy: soon() }) },
    { command: fileWriteCommand('profile/index.md', 'x', { ...attrs, uid: 0, startBy: soon() }) },
    { command: fileWriteCommand('profile/index.md', 'x'.repeat(1025), { ...attrs, startBy: soon() }) },
    { command: profileWrite({ startBy: now - 5 }) }, { command: profileWrite({ startBy: now + 3600 }) },
    { command: PROFILE_WRITE.replace(/^if [^\n]*\n/, '') },
    { command: PROFILE_WRITE.replace('base64 -d', 'base64 -d -i') },
  ]) assert.equal((await raw(w.guard, 'POST', `/api/disks/${disk}/exec`, body)).status, 403, JSON.stringify(body).slice(0, 120));
  assert.deepEqual(w.writes().slice(n), []);

  // Two "command" keys: the guard checks the last, as JSON.parse does, and sends only that one on.
  const twice = `{"command":${JSON.stringify('rm -rf /mnt/archil')},"command":${JSON.stringify(PROFILE_WRITE)}}`;
  assert.equal((await fetch(`${w.guard.url}/api/disks/${disk}/exec`, { method: 'POST', body: twice })).status, 200);
  assert.deepEqual(w.up.requests.at(-1).rawBody.toString(), JSON.stringify({ command: PROFILE_WRITE }));
  const m = w.writes().length;
  await w.api.putFile(disk, 'profile/index.md', '- name: Sam\n', attrs);
  assert.equal(w.up.requests.at(-1).search, '', 'no query on the exec');
  assert.equal(w.up.fake.disks.get(disk).files.get('profile/index.md'), '- name: Sam\n');
  assert.deepEqual(w.writes().slice(m), [`POST /api/disks/${disk}/exec`]);
  await assert.rejects(w.api.putFile(disk, 'profile/index.md', 'y'.repeat(2000), attrs), /guard: only the write of the small test profile/);
  // A write Archil is still running answers 202 with an id; only that id may then be read.
  later = true;
  assert.equal((await raw(w.guard, 'POST', `/api/disks/${disk}/exec?wait=60`, { command: profileWrite() })).status, 202);
  assert.equal(w.up.requests.at(-1).search, '', 'wait is not sent on with the exec');
  assert.equal((await raw(w.guard, 'GET', '/api/exec/x-other')).status, 403);
  assert.notEqual((await raw(w.guard, 'GET', '/api/exec/x-ours?wait=1')).status, 403);
  assert.equal((await raw(w.guard, 'GET', '/api/exec/x-ours?user=root')).status, 403);
  assert.deepEqual(w.guard.refused.filter((r) => !/small test profile|start within a few seconds|not started in this run|query|is not allowed/.test(r)), []);
});

test('guard: an image that already exists is never adopted, rebuilt twice or used (Reviewer repro 1)', async (t) => {
  // Archil answers 202 for an image that is ready, failed, has an earlier build or is old.
  const old = new Date(Date.now() - 3_600_000).toISOString();
  const now = new Date().toISOString();
  for (const data of [{ status: 'ready', created_at: now }, { status: 'failed', created_at: now }, { status: 'building', digest: 'sha256:x', created_at: now },
    { status: 'building', created_at: old }]) {
    const w = await world(t);
    const { imageId } = await w.up.fake.buildImage({ dockerfile: 'FROM theirs' });
    w.hook.fn = ({ method, path: p, body }) => (method === 'POST' && p === '/api/images'
      ? { status: 202, json: { success: true, data: { image_id: imageId, source: imageSource(body.dockerfile, body.context), ...data } } } : null);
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
  const odd = (o) => ({ status: 200, json: { success: true, data: { present: false, upload_url: 'http://127.0.0.1:1/u', ...o } } });
  for (const answer of [{ status: 200, json: { success: true, data: { present: true } } }, { status: 504, json: {} }, 'hang-up', { ...odd(), json: { ...odd().json, success: undefined } },
    odd({ present: 'false' }), odd({ present: undefined }), odd({ upload_url: ['http://127.0.0.1:1/u'] }), odd({ upload_url: 'nonsense' }), odd({ upload_headers: ['a'] }), odd({ upload_headers: { a: ['b'] } })]) {
    const c = await world(t);
    c.hook.fn = ({ path: p }) => (p === '/api/images/contexts' ? answer : null);
    await assert.rejects(c.image());
    assert.ok(c.guard.halted());
    assert.deepEqual(c.writes(), ['POST /api/images/contexts']);
  }
});

const isBuild = ({ method, path: p }) => method === 'POST' && p === '/api/images';
const isImageRead = ({ method, path: p }) => method === 'GET' && p.startsWith('/api/images/');
const builds = (w) => w.up.requests.filter(isBuild);

const HEADERS = (upload_headers) => ({ path: p, body }) => (p !== '/api/images/contexts' ? null : { status: 200, json: { success: true,
  data: { present: false, upload_url: 'http://127.0.0.1:1/u?X-Amz-Signature=secret-signature', upload_headers: upload_headers(body.size_bytes) } } });

test("guard: upload headers that can't be sent as asked stop the run before the upload, and only names are recorded", async (t) => {
  for (const [named, headers] of [
    ['expect', () => ({ expect: '100-continue' })], ['transfer-encoding', () => ({ 'Transfer-Encoding': 'chunked' })],
    ['connection', () => ({ connection: 'close' })], ['keep-alive', () => ({ 'keep-alive': 'secret-value' })], ['upgrade', () => ({ upgrade: 'secret-value' })],
    ['content-length', (n) => ({ 'content-length': String(n + 1) })], ['content-length', (n) => ({ 'Content-Length': `${n}, ${n}` })],
    ['content-length', (n) => ({ 'content-length': `${n}.0` })], ['content-length', () => ({ 'content-length': '' })],
    ['content-length', (n) => ({ 'content-length': String(n), 'Content-Length': String(n) })],
    ['x-amz-meta-a', () => ({ 'x-amz-meta-a': 'secret-value\nx: y' })], ['unusable name', () => ({ 'secret value': 'b' })],
  ]) {
    const w = await world(t, { intercept: HEADERS(headers) });
    await assert.rejects(w.image(), new RegExp(named), named);
    assert.equal(w.guard.halted().level, 'unclear', named);
    assert.match(w.guard.halted().why, new RegExp(named));
    assert.deepEqual(w.writes(), ['POST /api/images/contexts'], 'not uploaded, not built');
    const journal = await readFile(w.journalFile, 'utf8');
    assert.doesNotMatch(journal + w.guard.refused.join(), /secret|Signature/);
    assert.ok(Array.isArray(w.journal.entries.find((e) => e.op === 'context').headers), 'the names are recorded');
  }
});

test('guard: the upload carries the headers Archil asked for; a failed one is recorded without its address or signature', async (t) => {
  const w = await world(t);
  await w.image();
  const { headers } = w.up.requests.find((r) => r.path === '/signed-upload');
  assert.equal(headers['x-amz-checksum-sha256'], 'secret-checksum');
  assert.deepEqual(w.journal.entries.find((e) => e.op === 'context').headers, ['content-length', 'x-amz-checksum-sha256']);
  assert.doesNotMatch(await readFile(w.journalFile, 'utf8'), /secret|Signature/);

  const denied = '<Error><Code>SignatureDoesNotMatch</Code><StringToSign>secret-string</StringToSign></Error>';
  for (const [answer, why] of [[{ status: 403, raw: denied }, /^context upload answered HTTP 403 SignatureDoesNotMatch$/], ['hang-up', /^context upload: [A-Z_]+(: [\w ]+)?$/]]) {
    const b = await world(t, { intercept: ({ path: p }) => (p === '/signed-upload' ? answer : null) });
    const err = await b.image().then(() => null, (e) => e);
    assert.match(b.guard.halted().why, why);
    assert.deepEqual(b.writes(), ['POST /api/images/contexts', 'PUT /signed-upload'], 'sent once, not built');
    assert.doesNotMatch(await readFile(b.journalFile, 'utf8') + err.message, /secret/);
    if (answer === 'hang-up') assert.deepEqual(b.journal.entries.filter((e) => e.op === 'error').map((e) => [e.method, e.path]), [['PUT', '/upload']]);
  }
});

test("guard: the HTTP library the SDK brings in doesn't resend a write that failed", async (t) => {
  const w = await world(t);
  const { id } = await w.api.createDisk({ name: w.names.disks[0] }); // also loads that library
  const s = await w.api.createSandbox({ name: w.names.sandboxes[0], imageId: (await w.image()).imageId, network: DEFAULT_NETWORK, mounts: [{ diskId: id, path: '/x' }] });
  const busy = (status) => ({ status, json: { success: false, error: 'busy' } });
  for (const [method, p, answer] of [['POST', `/api/sandboxes/${s.id}/pause`, busy(429)], ['POST', `/api/sandboxes/${s.id}/pause`, busy(503)],
    ['POST', `/api/sandboxes/${s.id}/pause`, 'hang-up'], ['POST', `/api/sandboxes/${s.id}/stop`, busy(502)], ['POST', `/api/sandboxes/${s.id}/stop`, 'hang-up']]) {
    w.hook.fn = (r) => (r.method === method && r.path === p ? answer : null);
    const n = w.writes().length;
    await raw(w.guard, method, p);
    assert.deepEqual(w.writes().slice(n), [`${method} ${p}`], `${method} ${answer.status ?? answer}`);
  }
  for (const answer of [busy(429), busy(503), 'hang-up']) {
    const c = await world(t, { intercept: ({ method, path: p }) => (method === 'POST' && p === '/api/images' ? answer : null) });
    await assert.rejects(c.image());
    assert.equal(c.writes().filter((x) => x === 'POST /api/images').length, 1, `one build request after ${answer.status ?? answer}`);
  }
});

test('the cause of a failed request is logged without addresses', () => {
  const failed = (cause) => Object.assign(new TypeError('fetch failed'), { cause });
  const e = (message, code) => Object.assign(new Error(message), code ? { code } : {});
  assert.equal(causeOf(failed(e('invalid content-length header', 'UND_ERR_INVALID_ARG'))), 'UND_ERR_INVALID_ARG: invalid content-length header');
  assert.equal(causeOf(failed(e('Connect Timeout Error (https://x/?sig=1)', 'UND_ERR_CONNECT_TIMEOUT'))), 'UND_ERR_CONNECT_TIMEOUT');
  assert.equal(causeOf(failed(e('connect ECONNREFUSED 10.0.0.1', 'ECONNREFUSED'))), 'ECONNREFUSED');
  assert.equal(causeOf(e('Failed to parse URL from https://x/?sig=1')), 'Error');
});

test("guard: each run has its own random value, and it is in the Dockerfile and the context Archil gets", async (t) => {
  const seen = [];
  for (let i = 0; i < 2; i++) {
    const w = await world(t);
    await w.image();
    const [build] = builds(w);
    const upload = w.up.requests.find((x) => x.path === '/signed-upload');
    const label = /^LABEL archie\.run=([0-9a-f]{64})$/m.exec(build.body.dockerfile)[1];
    assert.equal(label, w.guard.imageNonce);
    assert.equal(fileInArchive(upload.rawBody, 'archie-run').trim(), label, 'in the uploaded archive');
    assert.equal(build.body.context, `sha256:${createHash('sha256').update(upload.rawBody).digest('hex')}`, 'and the build uses that archive');
    seen.push({ label, context: build.body.context, source: imageSource(build.body.dockerfile, build.body.context) });
  }
  for (const k of ['label', 'context', 'source']) assert.notEqual(seen[0][k], seen[1][k], k);

  // Without it, or with another one, no build is sent.
  const other = 'f'.repeat(64);
  for (const inContext of [null, other]) {
    const w = await world(t);
    await (inContext ? writeFile(path.join(w.contextDir, 'archie-run'), inContext) : rm(path.join(w.contextDir, 'archie-run')));
    await writeFile(path.join(w.contextDir, 'decoy'), w.guard.imageNonce);
    await assert.rejects(w.image());
    assert.match(w.guard.refused.at(-1), /context doesn't carry this run's random value/);
    assert.deepEqual(w.writes(), ['POST /api/images/contexts'], 'not uploaded, not built');
  }
  for (const dockerfile of ['FROM x\n', `FROM x\nLABEL archie.run=${other}\n`]) {
    const w = await world(t);
    await assert.rejects(w.api.buildImage({ dockerfile, contextDir: w.contextDir }), /Dockerfile doesn't carry this run's random value/);
    assert.equal(builds(w).length, 0);
  }
});

test('guard: one build request in a run, however slow the build: repeats are answered by reading the image', async (t) => {
  const w = await world(t);
  // The SDK asks again after two minutes of building. Make each read look three minutes later.
  let reads = 0;
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + reads * 180_000);
  w.hook.fn = (x) => {
    if (!isImageRead(x)) return null;
    reads++;
    const image = [...w.up.images.values()][0];
    return { status: 200, json: { success: true, data: { ...image, status: reads < 4 ? 'building' : 'ready' } } };
  };
  const { imageId, status } = await w.image();
  assert.equal(status, 'ready');
  assert.ok(w.journal.entries.filter((e) => e.op === 'call' && e.path === '/api/images').length >= 2, 'the SDK did repeat its request');
  // Pre-live row 15: the journal shows one build sent, and every repeat as answered by a read, not sent.
  const calls = w.journal.entries.filter((e) => e.op === 'call' && e.path === '/api/images');
  assert.equal(calls.filter((e) => e.sent !== false).length, 1, 'one build request sent to Archil');
  assert.ok(calls.slice(1).every((e) => e.answeredBy === 'read' && e.sent === false), JSON.stringify(calls));
  assert.ok(!('answeredBy' in calls[0]));
  assert.equal(builds(w).length, 1);
  const { body } = builds(w)[0];
  for (let i = 0; i < 3; i++) assert.equal((await raw(w.guard, 'POST', '/api/images', body)).status, 202);
  // A second or changed build, another context, or options on the request: refused.
  for (const [p, b] of [['/api/images', { ...body, dockerfile: `RUN x\n${body.dockerfile}` }], ['/api/images', { ...body, vcpu_count: 4 }], ['/api/images', { ...body, source: 'x' }],
    ['/api/images', { ...body, context: `sha256:${'a'.repeat(64)}` }], ['/api/images?wait=true', body], ['/api/images/contexts', { sha256: 'a', size_bytes: 1 }]]) {
    assert.equal((await raw(w.guard, 'POST', p, b)).status, 403, JSON.stringify(b).slice(0, 60));
  }
  assert.equal(builds(w).length, 1);
  assert.equal(w.guard.halted(), null);
  assert.deepEqual(w.journal.entries.filter((e) => e.op === 'created').map((e) => e.id), [imageId]);
  // Only our own image can be read.
  assert.equal((await raw(w.guard, 'GET', `/api/images/${'a'.repeat(64)}`)).status, 403);
});

test('guard: an interrupted or failed build ends the run; it is not requested again', async (t) => {
  for (const failure_reason of ['interrupted', 'invalid_source', undefined]) {
    const w = await world(t);
    w.hook.fn = (x) => (isImageRead(x) ? { status: 200, json: { success: true, data: { ...[...w.up.images.values()][0], status: 'failed', failure_reason } } } : null);
    await assert.rejects(w.image());
    w.hook.fn = null; // even if it looks fine later
    const { body } = builds(w)[0];
    assert.equal((await raw(w.guard, 'POST', '/api/images', body)).status, 403);
    assert.match(w.guard.halted().why, /image build failed/);
    await assert.rejects(w.api.createDisk({ name: w.names.disks[0] }), /stopped/);
    assert.equal(builds(w).length, 1);
  }
});

test("guard: the first answer must name the source computed from what we sent", async (t) => {
  // Checked once against a value worked out by hand, so the test doesn't only compare the function with itself.
  assert.equal(imageSource('FROM x\n', 'sha256:ab'), `dockerfile@sha256:${createHash('sha256').update(Buffer.from('46524f4d20780a007368613235363a6162', 'hex')).digest('hex')}`);
  for (const change of [() => undefined, () => null, () => 'docker.io/library/node:22', (s) => s.replace(/.$/, (c) => (c === '0' ? '1' : '0')), (s) => s.toUpperCase()]) {
    const w = await world(t);
    const id = 'ab'.repeat(32);
    w.hook.fn = (x) => (isBuild(x) ? { status: 202, json: { success: true, data: { image_id: id, status: 'building', created_at: new Date().toISOString(),
      source: change(imageSource(x.body.dockerfile, x.body.context)) } } } : null);
    await assert.rejects(w.image());
    assert.equal(w.guard.halted().level, 'unclear');
    assert.match(w.guard.halted().why, /built from/);
    assert.equal(w.journal.has('image', id), false);
    assert.deepEqual(w.journal.pending(), []);
    assert.equal(builds(w).length, 1);
  }
});

test("guard: the first image answer's fields must be well-formed, and its creation time close to now", async (t) => {
  const iso = (ms) => new Date(Date.now() + ms).toISOString();
  const now = iso(0);
  const bad = { created_at: [undefined, null, '', 'yesterday', [now], { a: now }, Date.now(), true, now.slice(0, 10), '2026-13-45T00:00:00Z', `${now} `, iso(180_000), iso(86_400_000), '9999-01-01T00:00:00Z'],
    status: [undefined, null, ['building'], 'Building', 1], digest: [1, true, ['sha256:x'], {}] };
  await Promise.all(Object.entries(bad).flatMap(([field, values]) => values.map(async (value) => {
    const what = `${field}: ${JSON.stringify(value)}`;
    const w = await world(t);
    const disk = await w.api.createDisk({ name: w.names.disks[0] });
    const id = 'ab'.repeat(32);
    w.hook.fn = (x) => (isBuild(x) ? { status: 202, json: { success: true, data: { image_id: id, source: imageSource(x.body.dockerfile, x.body.context),
      status: 'building', created_at: new Date().toISOString(), [field]: value } } } : null);
    await assert.rejects(w.image(), what);
    w.hook.fn = null;
    assert.equal(w.guard.halted()?.level, 'unclear', what);
    assert.equal(w.journal.has('image', id), false, what);
    assert.deepEqual(w.journal.pending(), [], what);
    const n = w.writes().length;
    await assert.rejects(w.api.deleteDisk(disk.id), /stopped/, what);
    assert.equal((await raw(w.guard, 'GET', `/api/images/${id}`)).status, 403, what);
    assert.equal(w.writes().length, n, what);
  })));
  // Within the allowance on either side, and with a null digest: ours.
  for (const ms of [-60_000, 60_000]) {
    const w = await world(t);
    const id = 'cd'.repeat(32);
    w.hook.fn = (x) => (isBuild(x) ? { status: 202, json: { success: true, data: { image_id: id, source: imageSource(x.body.dockerfile, x.body.context),
      status: 'building', digest: null, created_at: iso(ms) } } } : isImageRead(x) ? 'hang-up' : null);
    await w.image().catch(() => {});
    assert.equal(w.journal.has('image', id), true, String(ms));
    assert.equal(w.guard.halted(), null);
  }
});

test('guard: an exec token is kept back, and all writes stop, if the sandbox changed while it was issued', async (t) => {
  const { DEFAULT_NETWORK: network } = await import('../src/index.js');
  for (const [what, second] of Object.entries({
    'their disk attached': (s, w) => ({ ...s, mounts: [...s.mounts, { disk_id: w.others[0].id, path: '/theirs', read_only: false }] }),
    'ours swapped for theirs': (s, w) => ({ ...s, mounts: [{ ...s.mounts[0], disk_id: w.others[0].id }] }),
    'another path': (s) => ({ ...s, mounts: [{ ...s.mounts[0], path: '/b' }] }),
    'now read-only': (s) => ({ ...s, mounts: [{ ...s.mounts[0], read_only: true }] }),
    'ours detached': (s) => ({ ...s, mounts: [] }),
    'another subdirectory': (s) => ({ ...s, mounts: [{ ...s.mounts[0], subdirectory: 'other' }] }),
    'now conditional': (s) => ({ ...s, mounts: [{ ...s.mounts[0], conditional: true }] }),
    'another wait': (s) => ({ ...s, mounts: [{ ...s.mounts[0], queue_ms: 5 }] }),
    'a list for a disk id': (s) => ({ ...s, mounts: [{ ...s.mounts[0], disk_id: [s.mounts[0].disk_id] }] }),
    'mounts missing': (s) => ({ ...s, mounts: undefined }),
    'another name': (s) => ({ ...s, name: 'other' }),
    'another id': (s, w) => ({ ...s, sandbox_id: w.theirs.id }),
    'no answer': () => null,
    'not a success': () => 'failed',
  })) {
    const w = await world(t);
    const { imageId } = await w.image();
    const disk = await w.api.createDisk({ name: w.names.disks[0] });
    const s = await w.api.createSandbox({ name: w.names.sandboxes[0], imageId, mounts: [{ diskId: disk.id, path: '/a' }], network });
    const live = { sandbox_id: s.id, name: w.names.sandboxes[0], status: 'running', labels: {}, mounts: [{ disk_id: disk.id, path: '/a', read_only: false }] };
    let issued = false;
    let readsAfter = 0;
    w.hook.fn = ({ method, path: p }) => {
      if (p === `/api/sandboxes/${s.id}/connections`) { issued = true; return { status: 200, json: { success: true, data: { endpoint: 'ws://127.0.0.1:1', token: 'secret-token' } } }; }
      if (method !== 'GET' || p !== `/api/sandboxes/${s.id}`) return null;
      if (!issued) return { status: 200, json: { success: true, data: live } };
      readsAfter++;
      const data = second(live, w);
      if (data === 'failed') return { status: 200, json: { success: false, data: live } };
      return data ? { status: 200, json: { success: true, data } } : 'hang-up';
    };
    const res = await raw(w.guard, 'POST', `/api/sandboxes/${s.id}/connections`);
    const body = await res.text();
    assert.deepEqual([res.status, issued, readsAfter], [403, true, 1], what);
    assert.ok(!body.includes('secret-token'), what);
    assert.equal(w.guard.halted()?.level, 'unclear', what);
    w.hook.fn = null;
    const n = w.writes().length;
    for (const [method, p] of [['POST', `/api/sandboxes/${s.id}/connections`], ['POST', `/api/sandboxes/${s.id}/stop`], ['DELETE', `/api/disks/${disk.id}`]]) {
      assert.equal((await raw(w.guard, method, p)).status, 403, `${what}: ${method} ${p}`);
    }
    assert.equal(w.writes().length, n, what);
  }
});

test('guard: a valid refusal stops creates and retains recorded disks', async (t) => {
  const { DEFAULT_NETWORK: network } = await import('../src/index.js');
  for (const kind of ['disk', 'sandbox', 'image']) {
    const w = await world(t);
    const imageId = kind === 'sandbox' ? (await w.image()).imageId : null;
    const disk = await w.api.createDisk({ name: w.names.disks[0] });
    const route = { disk: '/api/disks', sandbox: '/api/sandboxes', image: '/api/images' }[kind];
    w.hook.fn = ({ method, path: p }) => (method === 'POST' && p === route ? { status: 403, json: { success: false, error: 'plan limit' } } : null);
    await assert.rejects({
      disk: () => w.api.createDisk({ name: w.names.disks[1] }),
      sandbox: () => w.api.createSandbox({ name: w.names.sandboxes[0], imageId, mounts: [{ diskId: disk.id, path: '/a' }], network }),
      image: () => w.image(),
    }[kind]());
    w.hook.fn = null;
    assert.equal(w.guard.halted().level, 'refused', kind);
    await assert.rejects(w.api.deleteDisk(disk.id), /disk storage is retained/, kind);
    assert.ok(w.up.fake.disks.has(disk.id), kind);
  }
});

test('guard: every later image answer is checked; a wrong one halts all writes, a server error only fails that read', async (t) => {
  await Promise.all(Object.entries({
    'another id': (d) => ({ status: 200, json: { success: true, data: { ...d, image_id: 'f'.repeat(64) } } }),
    'another source': (d) => ({ status: 200, json: { success: true, data: { ...d, source: 'x' } } }),
    'unknown status': (d) => ({ status: 200, json: { success: true, data: { ...d, status: 'odd' } } }),
    'no status': (d) => ({ status: 200, json: { success: true, data: { ...d, status: undefined } } }),
    'success false': (d) => ({ status: 200, json: { success: false, data: d } }),
    'null data': () => ({ status: 200, json: { success: true, data: null } }),
    'a list': (d) => ({ status: 200, json: { success: true, data: [d] } }),
    empty: () => ({ status: 200, raw: '' }),
    'not JSON': () => ({ status: 200, raw: '<html>' }),
    gone: () => ({ status: 404, json: { success: false } }),
  }).flatMap(([what, change]) => ['GET', 'repeat', 'sandbox create'].map(async (via) => {
      const w = await world(t);
      const { imageId } = await w.image();
      const disk = await w.api.createDisk({ name: w.names.disks[0] });
      const { body } = builds(w)[0];
      w.hook.fn = (x) => (isImageRead(x) ? change([...w.up.images.values()][0]) : null);
      const n = w.writes().length;
      const { DEFAULT_NETWORK: network } = await import('../src/index.js');
      const res = await (via === 'GET' ? raw(w.guard, 'GET', `/api/images/${imageId}`) : via === 'repeat' ? raw(w.guard, 'POST', '/api/images', body)
        : raw(w.guard, 'POST', '/api/sandboxes', { name: w.names.sandboxes[0], image_id: imageId, mounts: [], network }));
      assert.equal(res.status, 403, `${what} via ${via}`);
      assert.equal(w.guard.halted()?.level, 'unclear', `${what} via ${via}`);
      w.hook.fn = null;
      await assert.rejects(w.api.deleteDisk(disk.id), /stopped/);
      assert.deepEqual(w.writes().slice(n), [], `${what} via ${via}`);
  })));
  const w = await world(t);
  const { imageId } = await w.image();
  w.hook.fn = (x) => (isImageRead(x) ? { status: 503, json: { success: false } } : null);
  assert.equal((await raw(w.guard, 'GET', `/api/images/${imageId}`)).status, 503);
  assert.equal(w.guard.halted(), null);
});

test('guard: the one build request is used up at once: two together send one, and an unclear answer gives nothing back', async (t) => {
  // A valid build request, with its context uploaded and the build not yet sent.
  const prepared = async () => {
    const w = await world(t);
    const { gzipSync } = await import('node:zlib');
    const head = Buffer.alloc(512);
    head.write('archie-run'); head.write('0000644\0', 100); head.write(w.guard.imageNonce.length.toString(8).padStart(11, '0'), 124); head.write('0', 156);
    const gz = gzipSync(Buffer.concat([head, Buffer.from(w.guard.imageNonce.padEnd(512, '\0')), Buffer.alloc(1024)]));
    const digest = createHash('sha256').update(gz).digest('hex');
    assert.equal((await raw(w.guard, 'POST', '/api/images/contexts', { sha256: digest, size_bytes: gz.length })).status, 200);
    assert.equal((await fetch(`${w.guard.url}/upload`, { method: 'PUT', body: gz })).status, 200);
    return { w, body: { dockerfile: w.dockerfile, context: `sha256:${digest}` } };
  };
  for (const second of ['same', 'changed']) {
    const { w, body } = await prepared();
    const other = second === 'same' ? body : { ...body, dockerfile: `RUN x\n${body.dockerfile}` };
    // The first one's answer is held back until the other three have theirs.
    let others;
    const othersDone = new Promise((done) => { others = done; });
    let left = 3;
    w.hook.fn = (x) => (isBuild(x) ? othersDone.then(() => null) : null);
    const rs = await Promise.all([body, other, body, other].map(async (b) => {
      const res = await raw(w.guard, 'POST', '/api/images', b);
      if (res.status === 403 && --left === 0) others();
      return res;
    }));
    assert.deepEqual(rs.map((x) => x.status).sort(), [202, 403, 403, 403], second);
    assert.equal(builds(w).length, 1, second);
    assert.equal(w.journal.entries.filter((e) => e.op === 'intent' && e.kind === 'image').length, 1);
  }
  for (const answer of [{ status: 202, raw: '' }, { status: 504, json: {} }, 'hang-up', { status: 429, json: {} }]) {
    const { w, body } = await prepared();
    w.hook.fn = (x) => (isBuild(x) ? answer : null);
    assert.equal((await raw(w.guard, 'POST', '/api/images', body)).ok, false);
    w.hook.fn = null;
    for (let i = 0; i < 2; i++) assert.equal((await raw(w.guard, 'POST', '/api/images', body)).status, 403);
    // Not even by a new guard on the same journal, with nothing in memory.
    const again = await startGuard({ target: w.up.url, apiKey: 'real-key', journal: w.journal, plan: w.names, before: w.before });
    t.after(() => again.close());
    assert.equal((await raw(again, 'POST', '/api/images', body)).status, 403);
    assert.equal(builds(w).length, 1);
  }
});

test("guard: only this run's image can be read, and every sandbox must name it", async (t) => {
  const w = await world(t);
  const theirs = (await w.up.fake.buildImage({ dockerfile: 'FROM theirs' })).imageId;
  const reads = () => w.up.requests.filter((x) => x.path.startsWith('/api/images/') && x.method === 'GET').length;
  for (const id of [theirs, 'a'.repeat(64)]) assert.equal((await raw(w.guard, 'GET', `/api/images/${id}`)).status, 403, 'before the build');
  const { imageId } = await w.image();
  const n = reads();
  for (const p of [`/api/images/${theirs}`, `/api/images/${'a'.repeat(64)}`, '/api/images', '/api/images/', `/api/images/${imageId}?x=1`, `/api/images/${imageId.toUpperCase()}`]) {
    assert.equal((await raw(w.guard, 'GET', p)).status, 403, p);
  }
  assert.equal(reads(), n, 'none of those reached Archil');
  assert.equal((await raw(w.guard, 'GET', `/api/images/${imageId}`)).status, 200);

  const { DEFAULT_NETWORK: network } = await import('../src/index.js');
  const base = { name: w.names.sandboxes[0], mounts: [], network };
  for (const extra of [{}, { image_id: null }, { image_id: '' }, { image_id: theirs }, { image_id: 'a'.repeat(64) }, { image_id: [imageId] }, { base_image: 'node:22' },
    { image_id: imageId, base_image: 'node:22' }, { image_id: imageId, base_image: null }, { image_id: imageId, start: { command: 'x' } }]) {
    assert.equal((await raw(w.guard, 'POST', '/api/sandboxes', { ...base, ...extra })).status, 403, JSON.stringify(extra));
  }
  assert.ok(!w.writes().includes('POST /api/sandboxes'));
  assert.equal((await raw(w.guard, 'POST', '/api/sandboxes', { ...base, image_id: imageId })).status, 202, 'control');
});

test('guard: no sandbox is created before our image is ready', async (t) => {
  const w = await world(t);
  const { imageId } = await w.image();
  const { DEFAULT_NETWORK: network } = await import('../src/index.js');
  const image = [...w.up.images.values()][0];
  const create = async () => raw(w.guard, 'POST', '/api/sandboxes', { name: w.names.sandboxes[0], image_id: imageId, mounts: [], network });
  for (const reply of [{ status: 200, json: { success: true, data: { ...image, status: 'building' } } }, { status: 503, json: { success: false } }, 'hang-up']) {
    w.hook.fn = (x) => (isImageRead(x) ? reply : null);
    assert.equal((await create()).status, 403);
  }
  assert.ok(!w.writes().includes('POST /api/sandboxes'));
  w.hook.fn = null;
  assert.equal((await create()).status, 202, 'control: ready, and the same request goes through');
  const id = w.journal.entries.find((e) => e.kind === 'sandbox' && e.op === 'created').id;
  assert.ok(w.up.fake.sandboxes.has(id));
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
  assert.match((await (await raw(w.guard, 'POST', `/api/disks/${disk.id}/exec`, { command: profileWrite() })).json()).error, /not a profile disk/);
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
      ['a mount without a disk', answer({ ...live, mounts: [{ path: '/a' }] }), /malformed mount/],
      ['an empty mount', answer({ ...live, mounts: [null] }), /malformed mount/],
      ['their disk', answer({ ...live, mounts: [theirs] }), /not created by this run/],
      ['their disk next to ours', answer({ ...live, mounts: [ours, theirs] }), /not created by this run/],
      ['a list for a disk id', answer({ ...live, mounts: [{ ...ours, disk_id: [disk.id] }] }), /malformed mount/],
      ['not a success', { status: 200, json: { data: { ...live, mounts: [ours] } } }, /could not be checked/],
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
    if (op === 'connections') assert.match((await ok.json()).data.token, /^[0-9a-f-]{36}$/);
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
  const guard = await startGuard({ target: w.up.url, apiKey: 'real-key', journal, plan: w.names, before: w.before });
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

test('cleanup stops only what this run made, checks every name first, and can create nothing', async (t) => {
  const w = await diedMidRun(t);
  const d = w.up.fake.disks.get(w.user.profileDiskId);
  const name = d.name;
  d.name = 'renamed';
  await assert.rejects(w.clean(), /is named renamed/);
  assert.deepEqual(w.writes(), []);
  d.name = name;
  const { journal, code } = await w.clean();
  assert.equal(code, 0);
  assert.deepEqual(journal.pending().map((e) => e.name), [w.names.disks[2]], 'reported, not guessed at');
  const after = await inventory({ target: w.up.url, apiKey: 'real-key' });
  const diff = compare(w.before, after, journal);
  assert.deepEqual([diff.othersGone, diff.othersNew, diff.othersStatusChanged], [[], [], []]);
  assert.ok(diff.oursLeft.some((e) => e.kind === 'sandbox' && e.status === 'stopped'));
  assert.equal(diff.oursLeft.filter((e) => e.kind === 'disk').length, 2);
  assert.ok(!w.writes().some((x) => x.startsWith('DELETE ')));
  const guard = await startGuard({ target: w.up.url, apiKey: 'real-key', journal, plan: w.names, before: w.before, cleanupOnly: true });
  t.after(() => guard.close());
  const api = await createArchilApi({ apiKey: 'guarded', region: 'aws-us-west-2', baseUrl: guard.url });
  await assert.rejects(api.createDisk({ name: w.names.disks[3] }), /cleanup only/);
  await assert.rejects(api.deleteSandbox(w.user.sandboxId), /cannot delete them/);
  assert.ok(w.up.fake.sandboxes.has(w.user.sandboxId));
  for (const op of ['connections', 'start', 'resume']) {
    assert.match((await (await raw(guard, 'POST', `/api/sandboxes/${w.user.sandboxId}/${op}`)).json()).error, /cleanup only/);
  }
});

/** Archil took a sandbox away when its time ran out, as onTimeout 'delete' asks. */
const timedOut = async (w, id) => { if (w.up.fake.sandboxes.get(id).status === 'running') await w.up.fake.stopSandbox(id); await w.up.fake.deleteSandbox(id); };

test('cleanup and the after-check: control C gone once its time ran out is how it should end; any other sandbox gone is not', async (t) => {
  const w = await world(t, { run3C: true });
  const run = path.join(w.dir, 'run-c');
  await mkdir(run);
  const journal = startJournal(run, bound(), w.before);
  const guard = await startGuard({ target: w.up.url, apiKey: 'real-key', journal, plan: w.names, before: w.before });
  t.after(() => guard.close());
  await writeFile(path.join(w.contextDir, 'archie-run'), guard.imageNonce);
  const api = await createArchilApi({ apiKey: 'guarded', region: w.plan.region, baseUrl: guard.url });
  const { imageId } = await api.buildImage({ dockerfile: `FROM x\nLABEL archie.run=${guard.imageNonce}\n`, contextDir: w.contextDir });
  const made = await raw(guard, 'POST', '/api/sandboxes', { name: w.names.controlSandbox, image_id: imageId, max_ttl_seconds: 900, on_timeout: 'delete', network: { egress: { default: 'allow' } }, mounts: [] });
  assert.equal(made.status, 202);
  const c = journal.open().find(({ name }) => name === w.names.controlSandbox);
  journal.close();
  await timedOut(w, c.id);
  const wrote = w.writes().length;
  const said = [];
  const r = await cleanupRun({ dir: run, binding: bound(), names: w.names, journalSha256: await fileSha(path.join(run, 'journal.jsonl')),
    target: w.up.url, apiKey: 'real-key', say: (x) => said.push(x) });
  assert.equal(r.code, 0, said.join('\n'));
  assert.ok(said.some((x) => x.includes(`sandbox ${c.id}: control C, already gone`)), said.join('\n'));
  assert.ok(!said.some((x) => x.startsWith('sandbox state unresolved')), said.join('\n'));
  assert.deepEqual(w.writes().slice(wrote), [], 'cleanup changed nothing');
});

test('cleanup: a sandbox of the run that is not C and is gone stays unresolved', async (t) => {
  const w = await diedMidRun(t);
  await timedOut(w, w.user.sandboxId);
  const said = [];
  const r = await w.clean({ say: (x) => said.push(x) }).catch((err) => ({ err }));
  assert.ok(r.err || r.code === 1, 'not a clean end');
  if (r.err) assert.match(r.err.message, /could not be verified/);
});

test('cleanup reports unresolved sandbox creates and never adopts a matching name', async (t) => {
  const w = await diedMidRun(t);
  const name = w.names.sandboxes[1];
  const unrecorded = await w.up.fake.createSandbox({ name });
  await appendFile(w.journalFile, JSON.stringify({ op: 'intent', kind: 'sandbox', name }) + '\n');
  for (const outcome of ['pending', 'unclear']) {
    if (outcome === 'unclear') await appendFile(w.journalFile, JSON.stringify({ op: 'unclear', kind: 'sandbox', name }) + '\n');
    const messages = [];
    const { code, journal } = await w.clean({ say: (line) => messages.push(line) });
    journal.close();
    assert.equal(code, 1);
    assert.ok(messages.some((line) => line.includes(JSON.stringify({ kind: 'sandbox', name, outcome }))));
    assert.ok(!w.writes().some((line) => line.includes(unrecorded.id)));
    assert.equal(w.up.fake.sandboxes.get(unrecorded.id).status, 'running');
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

const mountLine = (m, i) => `${100 + i} 27 0:${50 + i} / ${m.path} ${m.readOnly ? 'ro' : 'rw'},relatime - fuse.archil ${m.diskId}[aws-us-west-2] rw,user_id=0`;
const ROOT_LINE = '27 1 254:0 / / rw,relatime shared:1 - ext4 /dev/vda rw';

/**
 * Answers for the commands the gate and the repro run. The mount check in front of each is really run, on what the
 * sandbox mounts (changed by `seen`); of the command itself only the outcome is simulated.
 */
function fakeGuest({ gatePasses = true, seen = (lines) => lines, log = [] } = {}, { root, sandbox, tenant }) {
  const ended = new Set();
  let nonce = null;
  return ({ sandboxId, command, env }) => {
    const argv = [...command.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1]);
    const [cmd, ...args] = uncheckedArgv(argv);
    const file = path.join(root, 'mountinfo');
    const { mounts } = sandbox(sandboxId);
    writeFileSync(file, [ROOT_LINE, ...seen(mounts.map(mountLine), [cmd, ...args], { sandbox: sandbox(sandboxId), tenant: tenant() })].join('\n') + '\n');
    const check = argv.slice(0, argv.length - args.length - 1);
    assert.deepEqual(check, checkedArgv(check.at(-1).split(' '), []), 'every command carries the check');
    const { status } = spawnSync(check[0], [...check.slice(1, 4), file, check.at(-1), 'true']);
    log.push([status, cmd, ...args]);
    if (status !== 0) return { exitCode: status };
    if (cmd === 'touch') return { exitCode: 1 }; // the profile is read-only
    if (cmd === 'node') { ({ nonce } = JSON.parse(env.ARCHIE_CC_GATE)); return { exitCode: gatePasses ? 0 : 1 }; }
    if (cmd === 'cat' && args[0].startsWith('/tmp/archie-gate-')) {
      const pick = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v[0]]));
      return { stdout: JSON.stringify({ nonce, layout: 'mounted',
        steps: { ...Object.fromEntries(GATE_ALLOWED.map((x) => [x, 'worked'])), ...Object.fromEntries(GATE_DENIED.map((x) => [x, 'denied'])) },
        probes: { inside: pick(GATE_PROBES.inside), outside: pick(GATE_PROBES.outside) } }) };
    }
    if (cmd.endsWith('run-group') && args[0] === 'end') { ended.add(args[1]); return {}; }
    if (cmd.endsWith('run-group') && ended.has(args[1])) return { exitCode: 1 };
    if (args.includes('archie-cc-run')) return { stdout: `${JSON.stringify({ type: 'result', status: 'succeeded', reply: 'ok' })}\n` };
    return {};
  };
}

async function rehearse(t, { intercept, guest } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'archie-rehearsal-'));
  const up = await startFakeArchil({ pageSize: 50, intercept, onExec: fakeGuest(guest, { root, sandbox: (id) => up.fake.sandboxes.get(id), tenant: () => disk.id }) });
  t.after(async () => { await up.close(); await rm(root, { recursive: true, force: true }); });
  const disk = await up.fake.createDisk({ name: 'tenant' });
  const theirs = await up.fake.createSandbox({ name: 'tenant-app', mounts: [{ diskId: disk.id, path: '/data' }] });
  const snapshot = JSON.stringify([[...up.fake.disks.values()], [...up.fake.sandboxes.values()]]);
  const plan = { runId: 'cd'.repeat(8), region: 'aws-us-west-2', gate: [randomUUID(), randomUUID(), randomUUID()], repro: [randomUUID(), randomUUID(), randomUUID()] };
  const planFile = path.join(root, 'plan.json');
  await writeFile(planFile, JSON.stringify(plan));
  const dir = claimRun(planFile, plan);
  const said = [];
  const code = await runPlan({ plan, names: planNames(plan), binding: { planSha256: 'p', commit: 'c', region: plan.region, runId: plan.runId }, dir,
    tree: REPO_ROOT, target: up.url, apiKey: 'real-key', say: (x) => said.push(x), stdio: 'ignore' });
  const read = (f) => readFile(path.join(dir, f), 'utf8');
  const summary = JSON.parse(await read('summary.json'));
  const journal = (await read('journal.jsonl')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(JSON.stringify([[up.fake.disks.get(disk.id)], [up.fake.sandboxes.get(theirs.id)]]), snapshot, "neighbours are unchanged");
  assert.ok(up.requests.every(({ method }) => method !== 'DELETE'), 'rehearsal sent no deletes');
  const ours = new Set(journal.filter((e) => e.op === 'created').map((e) => e.id));
  for (const x of up.requests.filter((y) => y.method !== 'GET')) {
    const id = /(dsk-[0-9a-f]+|[0-9a-f-]{36})/.exec(x.path)?.[1];
    if (id) assert.ok(ours.has(id), `${x.method} ${x.path} is ours`);
  }
  const sent = (what) => up.requests.filter((x) => `${x.method} ${x.path}` === what).length;
  return { up, code, summary, journal, read, sent, theirs, said, tenant: disk.id };
}

test('rehearsal: the whole run passes against the fake with one build, exec included, and leaves only the image', async (t) => {
  let reads = 0;
  const r = await rehearse(t, {
    intercept: ({ method, path: p, images }) => {
      if (method !== 'GET' || !p.startsWith('/api/images/') || ++reads > 2) return null; // building for the first two reads
      const { source } = images.values().next().value;
      return { status: 200, json: { success: true, data: { image_id: p.split('/').at(-1), source, status: 'building' } } };
    },
  });
  assert.deepEqual([r.summary.error, r.summary.halted, r.summary.blocked], [undefined, null, []]);
  assert.match(await r.read('gate.txt'), /^GATE PASSED$/m);
  assert.equal(JSON.parse(await r.read('repro.json')).ok, true);
  assert.equal(r.code, 0);
  assert.deepEqual([r.sent('POST /api/images'), r.sent('POST /api/images/contexts'), r.sent('PUT /signed-upload')], [1, 1, 1]);
  assert.deepEqual([r.sent('POST /api/disks'), r.sent('POST /api/sandboxes')], [8, 2]);
  assert.equal(r.summary.images.length, 1);
  for (const x of r.up.requests.filter((y) => y.method === 'POST' && y.path === '/api/sandboxes')) assert.equal(x.body.image_id, r.summary.images[0]);
  assert.deepEqual([r.summary.leftOpen, r.summary.othersGone, r.summary.othersNew, r.summary.othersStatusChanged], [[], [], [], []]);
  assert.equal(r.summary.recordedUntouchedDisks.length, 8);
  assert.equal(r.summary.oursLeft.filter((e) => e.kind === 'sandbox' && e.status === 'stopped').length, 2);
});

test("rehearsal: upload headers that can't be sent end the run with the reason in its summary, and nothing is created", async (t) => {
  const r = await rehearse(t, { intercept: HEADERS(() => ({ expect: '100-continue' })) });
  assert.equal(r.code, 1);
  assert.match(r.summary.error, /wants the header expect/);
  assert.equal(r.summary.errorCause, 'archie_guard');
  assert.equal(r.summary.halted.level, 'unclear');
  assert.equal(r.journal.filter((e) => ['intent', 'created'].includes(e.op)).length, 0);
});

test('rehearsal summary reports a sandbox create with a lost response', async (t) => {
  const r = await rehearse(t, {
    intercept: ({ method, path: p }) => method === 'POST' && p === '/api/sandboxes' ? 'hang-up' : null,
  });
  assert.equal(r.code, 1);
  assert.equal(r.summary.repro, null);
  assert.deepEqual(r.summary.unresolvedCreates.map(({ kind, outcome }) => ({ kind, outcome })), [{ kind: 'sandbox', outcome: 'unclear' }]);
});

test('rehearsal: a failed gate cleans up and skips the repro; an interrupted build creates nothing', async (t) => {
  const failed = await rehearse(t, { guest: { gatePasses: false } });
  assert.deepEqual([failed.code, failed.summary.gate, failed.summary.repro, failed.summary.leftOpen], [1, 1, null, []]);
  assert.match(await failed.read('gate.txt'), /^GATE FAILED$/m);

  const broken = await rehearse(t, {
    intercept: ({ method, path: p, images }) => (method === 'GET' && p.startsWith('/api/images/')
      ? { status: 200, json: { success: true, data: { image_id: p.split('/').at(-1), source: images.values().next().value.source, status: 'failed', failure_reason: 'interrupted' } } } : null),
  });
  assert.equal(broken.code, 1);
  assert.deepEqual([broken.sent('POST /api/images'), broken.sent('POST /api/disks'), broken.sent('POST /api/sandboxes')], [1, 0, 0]);
  assert.match(broken.summary.error, /stopped|build/);
});

test('rehearsal skips the repro when stopping the gate sandbox fails', async (t) => {
  let readEvidence = false;
  const r = await rehearse(t, {
    guest: { seen: (lines, [command, file]) => {
      if (command === 'cat' && file.startsWith('/tmp/archie-gate-')) readEvidence = true;
      return lines;
    } },
    intercept: ({ method, path: p }) => readEvidence && method === 'POST' && p.endsWith('/stop')
      ? { status: 403, json: { success: false, error: 'stop refused' } }
      : null,
  });
  assert.deepEqual([r.code, r.summary.gate, r.summary.repro], [1, 1, null]);
  assert.equal(r.summary.recordedUntouchedDisks.length, 4);
  assert.equal(r.summary.leftOpen.length, 1);
  assert.equal(r.summary.leftOpen[0].status, 'running');
});

test('rehearsal holds the repro when the recorded gate sandbox read returns an HTML 404', async (t) => {
  let readEvidence = false;
  const r = await rehearse(t, {
    guest: { seen: (lines, [command, file]) => {
      if (command === 'cat' && file.startsWith('/tmp/archie-gate-')) readEvidence = true;
      return lines;
    } },
    intercept: ({ method, path: p }) => readEvidence && method === 'GET' && /^\/api\/sandboxes\/[^/]+$/.test(p)
      ? { status: 404, raw: '<html>not found</html>' }
      : null,
  });
  assert.deepEqual([r.code, r.summary.gate, r.summary.repro], [1, 1, null]);
  assert.equal(r.sent('POST /api/sandboxes'), 1);
  assert.equal(r.summary.leftOpen[0].status, 'running');
});

test('rehearsal: the first command that sees a foreign disk is the last one sent, and cleanup still works', async (t) => {
  const foreign = mountLine({ path: '/theirs', diskId: 'dsk-00000000000fffff' }, 9);
  // In the last case the provisioner swallows the error and goes on to the next bot, which must not start it again.
  for (const [what, hit] of Object.entries({
    'first command': () => true,
    'gate: the policy test': (cmd) => cmd[0] === 'node',
    'repro: a run starts': (cmd) => cmd.includes('archie-cc-run'),
    'repro: a run ends': (cmd) => cmd[1] === 'end',
  })) {
    const log = [];
    const r = await rehearse(t, { guest: { log, seen: (lines, cmd) => (hit(cmd) ? [...lines, foreign] : lines) } });
    assert.equal(r.code, 1, what);
    assert.equal(log.filter(([status]) => status === MOUNTS_REFUSED).length, 1, what);
    assert.equal(log.at(-1)[0], MOUNTS_REFUSED, `${what}: nothing was sent after it`);
    assert.deepEqual([r.summary.halted, r.summary.leftOpen], [null, []], what);
    if (what.startsWith('repro')) assert.notEqual(r.summary.repro, 0, what);
    else assert.deepEqual([r.summary.gate, r.summary.repro], [1, null], what);
  }
});

test("rehearsal: a refusal on the very last run's end fails the repro and the run, though that run had succeeded", async (t) => {
  let last = null;
  const log = [];
  const r = await rehearse(t, { guest: { log, seen: (lines, cmd, { tenant }) => {
    if (cmd[1] === 'start' && cmd.some((a) => a.endsWith('-cold'))) last = cmd[2];
    return last && cmd[1] === 'end' && cmd[2] === last ? [...lines, mountLine({ path: '/theirs', diskId: tenant }, 9)] : lines;
  } } });
  assert.deepEqual([log.at(-1)[0], log.at(-1)[2], log.at(-1)[3]], [MOUNTS_REFUSED, 'end', last]);
  const repro = JSON.parse(await r.read('repro.json'));
  assert.ok(repro.steps.every((x) => x.ok), 'every step on its own went well');
  assert.deepEqual([repro.ok, r.summary.gate, r.summary.repro, r.code], [false, 0, 1, 1]);
  assert.match(repro.mountProblem, /doesn't show only this run's disks/);
  assert.deepEqual(r.summary.leftOpen, []);
});

test('rehearsal: with a foreign disk really attached during stop, nothing is sent to that disk', async (t) => {
  for (const hit of [(cmd) => cmd[0] === 'node', (cmd) => cmd.includes('archie-cc-run')]) {
    let attached = null;
    const r = await rehearse(t, { guest: { seen: (lines, cmd, { sandbox, tenant }) => {
      if (!hit(cmd)) return lines;
      attached = { diskId: tenant, path: '/theirs', readOnly: false };
      sandbox.mounts.push(attached);
      return sandbox.mounts.map(mountLine);
    } } });
    assert.equal(attached.diskId, r.tenant);
    assert.equal(r.code, 1);
    assert.deepEqual(r.up.requests.filter((x) => x.path.includes(r.tenant) || JSON.stringify(x.body ?? null).includes(r.tenant)), []);
    assert.deepEqual([r.summary.leftOpen, r.summary.othersGone], [[], []]);
  }
});

test('guard refuses deletion of recorded disks and sandboxes and any database', async (t) => {
  const w = await world(t);
  const disk = await w.api.createDisk({ name: w.names.disks[0] });
  const sandbox = await w.api.createSandbox({ name: w.names.sandboxes[0], imageId: (await w.image()).imageId, network: DEFAULT_NETWORK, mounts: [{ diskId: disk.id, path: '/x' }] });
  const n = w.writes().length;
  await assert.rejects(w.api.deleteDisk(disk.id), /disk storage is retained/);
  await assert.rejects(w.api.deleteSandbox(sandbox.id), /cannot delete them/);
  assert.equal((await raw(w.guard, 'DELETE', '/api/app-instances/database-id')).status, 403);
  assert.equal((await raw(w.guard, 'DELETE', '/api/apps/postgres/instances/database-id')).status, 403);
  assert.deepEqual(w.writes().slice(n), []);
  assert.ok(w.up.fake.disks.has(disk.id));
});

test('lists from Archil are checked before use: the inventory and the name lookup', async (t) => {
  const w = await world(t);
  const item = { id: 'dsk-00000000000000aa', name: 'x' };
  for (const json of [{ data: [item] }, { success: false, data: [item] }, { success: true, data: item }, { success: true, data: [[item]] }, { success: true, data: [{ ...item, id: [item.id] }] },
    { success: true, data: [null] }, { success: true, data: [item], nextCursor: ['1'] }, { success: true, data: [item], nextCursor: { a: 1 } }]) {
    w.hook.fn = ({ path: p }) => (p === '/api/disks' ? { status: 200, json } : null);
    await assert.rejects(inventory({ target: w.up.url, apiKey: 'real-key' }), /inventory/, JSON.stringify(json));
  }
  w.hook.fn = ({ method, path: p }) => (method === 'GET' && p === '/api/disks' ? { status: 200, json: { data: [] } } : null);
  await assert.rejects(w.api.createDisk({ name: w.names.disks[0] }), /could not check whether/);
  assert.deepEqual(w.writes(), []);
});

test('run 3 plan: two users of one bot each make 6 disks and 2 sandboxes; each disk has one sandbox; only B\'s profile may be written', () => {
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [userA, botA, userB, botB] = ids;
  const names = planNames({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', run3: ids });
  assert.deepEqual(names.disks, [`archie-run3-h-${userA}`, `archie-run3-u-${userA}`, `archie-run3-b-${botA}`, `archie-run3-h-${userB}`, `archie-run3-u-${userB}`, `archie-run3-b-${botB}`]);
  assert.deepEqual(names.sandboxes, [`archie-run3-s-${userA}`, `archie-run3-s-${userB}`]);
  assert.deepEqual(names.profileDisks, [`archie-run3-u-${userB}`]);
  const n = namesFor('archie-run3');
  assert.deepEqual(names.mounts, {
    [`archie-run3-s-${userA}`]: { [`archie-run3-h-${userA}`]: { path: GUEST.home, readOnly: false }, [`archie-run3-u-${userA}`]: { path: GUEST.user, readOnly: true }, [`archie-run3-b-${botA}`]: { path: n.botPath(botA), readOnly: false } },
    [`archie-run3-s-${userB}`]: { [`archie-run3-h-${userB}`]: { path: GUEST.home, readOnly: false }, [`archie-run3-u-${userB}`]: { path: GUEST.user, readOnly: true }, [`archie-run3-b-${botB}`]: { path: n.botPath(botB), readOnly: false } },
  });
  const bad = (plan, why) => assert.throws(() => planNames({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', ...plan }), why);
  bad({ run3: ids.slice(0, 3) }, /run3 needs/);
  bad({ run3: [...ids, randomUUID(), randomUUID()] }, /run3 needs/);
  assert.equal(names.controlSandbox, undefined, 'no C unless a fifth id is given');
  bad({ run3: 'x' }, /run3 needs/);
  bad({ run3: [userA, botA, userA, botB] }, /not distinct/);
  bad({ run3: ids, gate: [randomUUID(), randomUUID(), randomUUID()] }, /takes no gate or repro/);
  bad({ run3: ids, repro: [randomUUID(), randomUUID(), randomUUID()] }, /takes no gate or repro/);
  bad({}, /gate and repro need/);
});

async function run3Users(w) {
  const [userA, botA, userB, botB] = w.plan.run3;
  const store = createMemoryStore();
  for (const [u, b] of [[userA, botA], [userB, botB]]) { store.addUser(u); store.addBot(b, u); }
  const { imageId } = await w.image();
  const prov = createProvisioner({ api: w.api, store, imageId, names: namesFor('archie-run3'), ...SETTLE });
  return { userA, botA, userB, botB, store, prov, imageId };
}

test('guard, run 3: one build, both users, one seed for B, runs on both sandboxes, the control read of B\'s disk', async (t) => {
  const w = await world(t, { run3: true });
  const snapshot = JSON.stringify([w.others.map((d) => w.up.fake.disks.get(d.id)), w.up.fake.sandboxes.get(w.theirs.id)]);
  const { userA, botA, userB, botB, store, prov, imageId } = await run3Users(w);
  for (const [u, b] of [[userA, botA], [userB, botB]]) {
    await prov.provisionUser(u);
    if (u === userB) await prov.seedProfile(u, 'index.md', '- name: B\n');
    await prov.addBot(u, b);
  }
  for (const u of [userA, userB]) {
    const proc = await w.api.run((await store.getUser(u)).sandboxId, ['true']);
    assert.equal((await proc.wait()).exitCode, 0, `a run in ${u}'s sandbox`);
  }
  const bHome = (await store.getUser(userB)).homeDiskId;
  assert.equal((await w.api.getDisk(bHome))?.name, `archie-run3-h-${userB}`, "the control: B's disk, read through the guard");
  assert.deepEqual(w.guard.refused, []);

  const aProfile = (await store.getUser(userA)).profileDiskId;
  const bProfile = (await store.getUser(userB)).profileDiskId;
  assert.equal((await raw(w.guard, 'POST', `/api/disks/${bProfile}/exec`, { command: profileWrite() })).status, 403, 'only one seed, no retry');
  assert.equal((await raw(w.guard, 'POST', `/api/disks/${aProfile}/exec`, { command: profileWrite() })).status, 403, "A's profile is not written");
  const n = w.up.requests.length;
  await assert.rejects(w.image(), /guard:/, 'one build per run');
  for (const [m, p] of [['DELETE', `/api/disks/${bHome}`], ['DELETE', `/api/sandboxes/${(await store.getUser(userA)).sandboxId}`]]) {
    assert.equal((await raw(w.guard, m, p)).status, 403, `${m} ${p}`);
  }
  assert.equal(w.up.requests.filter((r) => r.method !== 'GET').length, w.up.requests.slice(0, n).filter((r) => r.method !== 'GET').length, 'none of those wrote anything');
  for (const u of [userA, userB]) await w.api.stopSandbox((await store.getUser(u)).sandboxId);

  const created = w.journal.entries.filter((e) => e.op === 'created');
  assert.deepEqual(created.filter((e) => e.kind !== 'image').map((e) => e.name).sort(), [...w.names.disks, ...w.names.sandboxes].sort(), '6 disks and 2 sandboxes');
  assert.deepEqual(created.filter((e) => e.kind === 'image').map((e) => e.id), [imageId], 'one image, built in this run');
  assert.deepEqual(w.up.requests.filter((r) => r.path.endsWith('/exec')).map((r) => r.path), [`/api/disks/${bProfile}/exec`], "one exec, B's seed");
  assert.equal(JSON.stringify([w.others.map((d) => w.up.fake.disks.get(d.id)), w.up.fake.sandboxes.get(w.theirs.id)]), snapshot, 'neighbours are unchanged');
});

test("guard, run 3: a disk goes only into its own user's sandbox, at its path, the profile read-only", async (t) => {
  const w = await world(t, { run3: true });
  const { userA, userB, imageId } = await run3Users(w);
  const disk = async (name) => (await w.api.createDisk({ name })).id;
  const [aHome, aProfile, bHome] = [await disk(`archie-run3-h-${userA}`), await disk(`archie-run3-u-${userA}`), await disk(`archie-run3-h-${userB}`)];
  const base = { name: `archie-run3-s-${userA}`, image_id: imageId, network: DEFAULT_NETWORK };
  const ok = [{ disk_id: aHome, path: GUEST.home }, { disk_id: aProfile, path: GUEST.user, read_only: true }];
  for (const [label, mounts] of [
    ["B's home in A", [...ok, { disk_id: bHome, path: '/mnt/b' }]],
    ["B's home as A's home", [{ disk_id: bHome, path: GUEST.home }, ok[1]]],
    ['the profile writable', [ok[0], { disk_id: aProfile, path: GUEST.user }]],
    ['the profile read_only false', [ok[0], { disk_id: aProfile, path: GUEST.user, read_only: false }]],
    ['the home elsewhere', [{ disk_id: aHome, path: '/' }, ok[1]]],
    ['the profile at the home path', [{ disk_id: aProfile, path: GUEST.home, read_only: true }]],
    ['mounts not a list', { disk_id: aHome }],
  ]) assert.equal((await raw(w.guard, 'POST', '/api/sandboxes', { ...base, mounts })).status, 403, label);
  assert.ok(!w.writes().includes('POST /api/sandboxes'));
  assert.equal((await raw(w.guard, 'POST', '/api/sandboxes', { ...base, mounts: ok })).status, 202, 'control');
  const sandbox = w.journal.entries.find((e) => e.op === 'created' && e.kind === 'sandbox').id;
  assert.equal((await raw(w.guard, 'POST', `/api/sandboxes/${sandbox}/stop`)).status, 200);
  assert.equal((await raw(w.guard, 'POST', `/api/sandboxes/${sandbox}/start`, { mounts: [...ok, { disk_id: bHome, path: '/mnt/b' }] })).status, 403, "a start with B's disk");

  // What Archil reports is checked too, before code runs: B's disk showing up in A, or the profile writable.
  for (const extra of [{ disk_id: bHome, path: '/mnt/b', read_only: false }, { disk_id: aProfile, path: GUEST.user, read_only: false }, { disk_id: aHome, path: GUEST.home, subdirectory: 'x' }]) {
    w.hook.fn = (x) => (x.method === 'GET' && x.path === `/api/sandboxes/${sandbox}`
      ? { status: 200, json: { success: true, data: { sandbox_id: sandbox, name: base.name, status: 'running', mounts: [{ disk_id: aHome, path: GUEST.home, read_only: false }, extra] } } } : null);
    assert.equal((await raw(w.guard, 'POST', `/api/sandboxes/${sandbox}/connections`)).status, 403, JSON.stringify(extra));
  }
  assert.ok(!w.writes().some((x) => x.endsWith('/connections')));
});

test('guard: a read names one disk or sandbox this run created; no lists, no one else\'s', async (t) => {
  const w = await world(t);
  const ours = (await w.api.createDisk({ name: w.names.disks[0] })).id;
  const n = w.up.requests.length;
  for (const p of [`/api/disks/${w.others[0].id}`, `/api/sandboxes/${w.theirs.id}`, '/api/disks', '/api/sandboxes', '/api/disks/', `/api/disks?name=${w.others[0].name}`,
    '/api/sandboxes?labels=app%3Darchie-bot', `/api/disks/${ours}?x=1`]) {
    assert.equal((await raw(w.guard, 'GET', p)).status, 403, p);
  }
  assert.equal(w.up.requests.length, n, 'none of those reached Archil');
  assert.equal((await raw(w.guard, 'GET', `/api/disks/${ours}`)).status, 200, 'control');
});

/** A map as QA's harness writes it when every probe passed (canary values already replaced by their names). */
function goodMap(nonce, a, b) {
  const outcomes = Object.fromEntries([...RUN3_OUTCOMES, 'egress inside api.anthropic.com', 'egress outside api.anthropic.com'].map((k) => [k, RUN3_COVERED[k] ?? 'pass: ok']));
  return { nonce, region: 'aws-us-west-2', passed: true, bashAllows: [], verdict: { passed: true, why: [], inconclusive: [], outcomes },
    evidence: { nonce, layout: 'mounted', bash: 'worked', cross: { disks: { a, b } } } };
}

/** A stand-in for QA's security-run3.mjs: the same calls through the guard, and the map it writes. */
const RUN3_STANDIN = (src, { passed = true, seeds = 1, map: tamper = '' } = {}) => `
import { writeFileSync } from 'node:fs';
import { RUN3_OUTCOMES, RUN3_COVERED } from ${JSON.stringify(new URL('../scripts/shared-account.mjs', import.meta.url).href)};
import { createArchilApi, createProvisioner, createMemoryStore, namesFor } from ${JSON.stringify(src)};
const [userA, botA, userB, botB] = process.env.ARCHIE_IDS.split(',');
const out = process.argv[process.argv.indexOf('--out') + 1], map = process.argv[process.argv.indexOf('--map') + 1];
const api = await createArchilApi({ baseUrl: process.env.ARCHIE_GUARD_URL });
const store = createMemoryStore();
for (const [u, b] of [[userA, botA], [userB, botB]]) { store.addUser(u); store.addBot(b, u); }
const prov = createProvisioner({ api, store, imageId: process.env.ARCHIE_SANDBOX_IMAGE_ID, names: namesFor('archie-run3'), settle: { waitMs: 40, retryMs: 10, callMs: 20 } });
for (const [u, b] of [[userA, botA], [userB, botB]]) {
  await prov.provisionUser(u);
  if (u === userB) for (let i = 0; i < ${seeds}; i++) await prov.seedProfile(u, 'index.md', '- name: B\\n').catch(() => {});
  await prov.addBot(u, b);
}
for (const u of [userA, userB]) await (await api.run((await store.getUser(u)).sandboxId, ['true'])).wait();
await api.getDisk((await store.getUser(userB)).homeDiskId);
for (const u of [userA, userB]) await api.stopSandbox((await store.getUser(u)).sandboxId);
writeFileSync(out, 'RUN 3 ${passed ? 'PASSED' : 'FAILED'}\\n');
const disksOf = async (u, b) => { const x = await store.getUser(u); return [x.homeDiskId, x.profileDiskId, (await store.getBot(b)).diskId]; };
const m = goodMap('n-1', await disksOf(userA, botA), await disksOf(userB, botB));
m.passed = ${passed};
${tamper}
writeFileSync(map, JSON.stringify(m));
${goodMap}
process.exitCode = ${passed ? 0 : 1};
`;

async function rehearse3(t, standin) {
  const root = await mkdtemp(path.join(tmpdir(), 'archie-run3-'));
  const up = await startFakeArchil({ pageSize: 50 });
  t.after(async () => { await up.close(); await rm(root, { recursive: true, force: true }); });
  const tenant = await up.fake.createDisk({ name: 'tenant' });
  const scripts = path.join(root, 'scripts');
  await mkdir(scripts);
  if (standin) await writeFile(path.join(scripts, 'security-run3.mjs'), RUN3_STANDIN(new URL('../src/index.js', import.meta.url).href, standin));
  const plan = { runId: 'ef'.repeat(8), region: 'aws-us-west-2', run3: [randomUUID(), randomUUID(), randomUUID(), randomUUID()] };
  const planFile = path.join(root, 'plan.json');
  await writeFile(planFile, JSON.stringify(plan));
  const dir = claimRun(planFile, plan);
  const code = await runPlan({ plan, names: planNames(plan), binding: { planSha256: 'p', commit: 'c', region: plan.region, runId: plan.runId }, dir,
    tree: REPO_ROOT, target: up.url, apiKey: 'real-key', say: () => {}, stdio: 'ignore', scripts });
  const summary = JSON.parse(await readFile(path.join(dir, 'summary.json'), 'utf8'));
  assert.ok(!up.requests.some((r) => r.path === `/api/disks/${tenant.id}` || r.method === 'DELETE'), 'no read of the tenant, no deletes');
  return { code, summary, up };
}

test('rehearsal, run 3: builds one image, and passes on positive evidence only', async (t) => {
  const r = await rehearse3(t, {});
  assert.deepEqual([r.summary.run3, r.summary.run3Evidence, r.summary.blocked, r.summary.halted], [0, [], [], null]);
  assert.equal(r.code, 0);
  assert.equal(r.summary.images.length, 1);
  assert.equal(r.up.requests.filter((x) => x.method === 'POST' && x.path === '/api/images').length, 1);
  assert.equal(r.summary.recordedUntouchedDisks.length, 6);
  assert.equal(r.summary.oursLeft.filter((e) => e.kind === 'sandbox' && e.status === 'stopped').length, 2);
});

test('rehearsal, run 3: fails when the map does not say passed, the harness is missing, or the seed was retried', async (t) => {
  const failed = await rehearse3(t, { passed: false });
  assert.equal(failed.code, 1);
  assert.match(failed.summary.run3Evidence.join('\n'), /does not say passed/);
  for (const [tamper, why] of [
    ['m.verdict = null;', /verdict did not pass/],
    ['m.verdict.outcomes = {};', /outcomes missing/],
    ["m.verdict.outcomes['path inside bProfile'] = 'FAIL: read';", /not passed: path inside bProfile/],
    ['m.evidence = {};', /not from the run/],
    ['m.evidence.cross.disks.b = m.evidence.cross.disks.b.slice(0, 2);', /disks for B/],
    ['m.evidence.cross.disks.a = m.evidence.cross.disks.b;', /disks for A/],
    ['Object.keys(m).forEach((k) => delete m[k]); m.passed = null;', /does not say passed/],
  ]) {
    const r = await rehearse3(t, { map: tamper });
    assert.equal(r.summary.run3, 0, 'the harness itself exited 0');
    assert.equal(r.code, 1, tamper);
    assert.match(r.summary.run3Evidence.join('\n'), why, tamper);
  }
  const twice = await rehearse3(t, { seeds: 2 });
  assert.equal(twice.summary.run3, 0, 'the harness itself said it passed');
  assert.equal(twice.code, 1);
  assert.match(twice.summary.run3Evidence.join('\n'), /refused a request/);
});

test('rehearsal, run 3: without the harness nothing is read, built or written', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'archie-run3-'));
  const up = await startFakeArchil({ pageSize: 50 });
  t.after(async () => { await up.close(); await rm(root, { recursive: true, force: true }); });
  const plan = { runId: 'ef'.repeat(8), region: 'aws-us-west-2', run3: [randomUUID(), randomUUID(), randomUUID(), randomUUID()] };
  await mkdir(path.join(root, 'run'));
  await assert.rejects(runPlan({ plan, names: planNames(plan), binding: {}, dir: path.join(root, 'run'), tree: REPO_ROOT, target: up.url, apiKey: 'real-key',
    say: () => {}, stdio: 'ignore', scripts: root }), /not in this commit/);
  assert.equal(up.requests.length, 0);
  assert.deepEqual(await readdir(path.join(root, 'run')), []);
});

test('run 3 map: null, empty or unrelated evidence is no evidence', () => {
  const names = planNames({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', run3: [randomUUID(), randomUUID(), randomUUID(), randomUUID()] });
  const journal = { entries: names.disks.map((name, i) => ({ op: 'created', kind: 'disk', name, id: `dsk-${i}` })) };
  const ids = names.disks.map((_, i) => `dsk-${i}`);
  const map = () => goodMap('n', ids.slice(0, 3), ids.slice(3));
  assert.deepEqual(run3MapFaults(map(), { journal, names }), []);
  for (const bad of [null, undefined, 'passed', [], {}, { passed: 'true' }]) assert.deepEqual(run3MapFaults(bad, { journal, names }), ['the outcome map does not say passed'], String(bad));
  const tamper = (f) => { const m = map(); f(m); return run3MapFaults(m, { journal, names }).join('\n'); };
  assert.match(tamper((m) => { m.verdict.why = ['x']; }), /verdict did not pass/);
  assert.match(tamper((m) => { m.verdict.outcomes['network A to B'] = 'inconclusive: same address'; }), /not passed: network A to B/, 'A to B is covered, never inconclusive');
  assert.match(tamper((m) => { m.verdict.outcomes['mounts A has none of B'] = 'inconclusive: x'; }), /not passed: mounts A has none of B/);
  assert.match(tamper((m) => { delete m.verdict.outcomes['egress outside api.anthropic.com']; }), /missing: egress outside/);
  assert.match(tamper((m) => { m.evidence.nonce = 'other'; }), /not from the run/);
  assert.match(tamper((m) => { m.evidence.layout = 'copied'; }), /mounted disks/);
});

test('run 3 evidence: every planned create, one image, one accepted seed, nothing unresolved, a clean guard', () => {
  const names = planNames({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', run3: [randomUUID(), randomUUID(), randomUUID(), randomUUID()] });
  const good = () => [
    ...[...names.disks.map((name) => ['disk', name]), ...names.sandboxes.map((name) => ['sandbox', name]), ['image', 'img']].flatMap(([kind, name]) => [{ op: 'intent', kind, name }, { op: 'created', kind, name, id: name }]),
    { op: 'call', method: 'POST', path: '/api/disks/dsk-1/exec', status: 200 },
  ];
  const check = (entries, { halted = null, refused = [] } = {}) => run3Evidence({
    file: () => '/nonexistent', names, journal: { entries, pending: () => [] }, guard: { halted: () => halted, refused },
  }).filter((x) => x !== 'no outcome map');
  assert.deepEqual(check(good()), []);
  assert.match(check(good().filter((e) => !(e.op === 'created' && e.name === names.disks[2]))).join(), /not exactly the planned 6/);
  assert.match(check(good().filter((e) => !(e.op === 'created' && e.kind === 'image'))).join(), /one image/);
  assert.match(check([...good(), { op: 'unclear', kind: 'disk', name: 'x' }]).join(), /no clear outcome/);
  assert.match(check(good().filter((e) => e.op !== 'call')).join(), /seed/);
  assert.match(check([...good().slice(0, -1), { op: 'call', method: 'POST', path: '/api/disks/dsk-1/exec', status: 500 }]).join(), /seed/);
  assert.match(check(good(), { halted: { level: 'refused' } }).join(), /stopped the run/);
  assert.match(check(good(), { refused: ['x'] }).join(), /refused a request/);
});

test('run 3 plan, control C: a fifth id adds one sandbox with no disks, the only one with the open network', () => {
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const names = planNames({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', run3: ids });
  const c = `archie-run3-s-${ids[4]}`;
  assert.deepEqual(names.sandboxes, [`archie-run3-s-${ids[0]}`, `archie-run3-s-${ids[2]}`, c]);
  assert.equal(names.controlSandbox, c);
  assert.deepEqual(names.mounts[c], {});
  assert.equal(names.disks.length, 6);
  assert.throws(() => planNames({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', run3: [...ids.slice(0, 4), ids[2]] }), /not distinct/);
});

test('guard, control C: only C may have the open network, exactly, and with no disk', async (t) => {
  const w = await world(t, { run3C: true });
  const { imageId } = await w.image();
  const [a, , c] = w.names.sandboxes;
  const open = { egress: { default: 'allow' } };
  const send = (body) => raw(w.guard, 'POST', '/api/sandboxes', { image_id: imageId, max_ttl_seconds: 600, ...body });
  const refusedWith = async (body, why) => { const r = await send(body); assert.equal(r.status, 403); assert.match(await r.text(), why); };
  await refusedWith({ name: a, network: open }, /not the production one/);
  await refusedWith({ name: c, network: JSON.parse(JSON.stringify(DEFAULT_NETWORK)) }, /exactly the open network/);
  for (const network of [undefined, { egress: { default: 'allow', allow: [] } }, { egress: { default: 'allow', deny: ['10.0.0.0/8'] } }, { egress: { default: 'allow' }, ingress: {} }])
    await refusedWith({ name: c, network }, /exactly the open network/);
  await refusedWith({ name: c, network: open, mounts: [{ disk_id: w.others[0].id, path: '/mnt/x' }] }, /not created by this run/);
  await refusedWith({ name: c, network: open, mounts: {} }, /not a list/);
  assert.deepEqual(w.writes().filter((x) => x.startsWith('POST /api/sandboxes')), [], 'nothing refused reached Archil');
  const r = await send({ name: c, network: open, mounts: [] });
  assert.equal(r.status, 202);
  assert.deepEqual(w.journal.open().filter(({ kind }) => kind === 'sandbox').map(({ name }) => name), [c]);
  assert.equal((await send({ name: c, network: open })).status, 403, 'and only once');
  const id = w.journal.open().find(({ name }) => name === c).id;
  for (const op of ['start', 'pause', 'resume']) {
    const x = await raw(w.guard, 'POST', `/api/sandboxes/${id}/${op}`, op === 'start' ? { mounts: [] } : undefined);
    assert.equal(x.status, 403, op);
    assert.match(await x.text(), /control sandbox C is not/);
  }
  assert.equal((await raw(w.guard, 'POST', `/api/sandboxes/${id}/stop`)).status < 300, true, 'a stop still goes through');
});

test("guard, control C: Archil's read leaving out mounts counts as none, only for C by its recorded id, and only if C was asked for none", async (t) => {
  const w = await world(t, { run3C: true });
  const { imageId } = await w.image();
  const [a, , c] = w.names.sandboxes;
  const made = async (body) => { const r = await raw(w.guard, 'POST', '/api/sandboxes', { image_id: imageId, ...body }); assert.equal(r.status, 202, await r.text()); };
  await made({ name: c, network: { egress: { default: 'allow' } }, max_ttl_seconds: 600 });
  await made({ name: a, network: JSON.parse(JSON.stringify(DEFAULT_NETWORK)), mounts: [] });
  const idOf = (name) => w.journal.open().find((e) => e.name === name).id;
  const [cId, aId] = [idOf(c), idOf(a)];
  assert.equal(w.journal.entries.find((e) => e.op === 'created' && e.id === cId).noMounts, true);
  assert.equal(w.journal.entries.find((e) => e.op === 'created' && e.id === aId).noMounts, undefined);
  const reads = {};
  w.hook.fn = ({ method, path: p }) => (method === 'GET' && p.startsWith('/api/sandboxes/') ? reads[p.split('/')[3]] ?? null : null);
  const answer = (data) => ({ status: 200, json: { success: true, data } });
  const read = (id, name, more = {}) => answer({ sandbox_id: id, name, status: 'running', labels: {}, ...more });
  const enter = (id) => raw(w.guard, 'POST', `/api/sandboxes/${id}/connections`);
  const n = w.writes().length;
  for (const [what, id, reply, why] of [
    ['A with mounts missing', aId, read(aId, a), /no mount information/],
    ['C with mounts null', cId, read(cId, c, { mounts: null }), /no mount information/],
    ['C with mounts not a list', cId, read(cId, c, { mounts: {} }), /no mount information/],
    ['C with a disk', cId, read(cId, c, { mounts: [{ disk_id: w.others[0].id, path: '/x', read_only: false }] }), /not created by this run/],
    ["C's name on A's id", aId, read(aId, c), /could not be checked/],
    ["another id answering for C", cId, read(aId, c), /could not be checked/],
  ]) {
    reads[id] = reply;
    const r = await enter(id);
    assert.equal(r.status, 403, what);
    assert.match((await r.json()).error, why, what);
    delete reads[id];
  }
  assert.deepEqual(w.writes().slice(n), [], 'nothing was sent');
  reads[cId] = read(cId, c);
  const ok = await enter(cId);
  assert.equal(ok.status, 200, 'C with mounts missing');
  assert.deepEqual(w.writes().slice(n), [`POST /api/sandboxes/${cId}/connections`]);
});

test('guard, control C: a set, short lifetime and no more than the production shape', async (t) => {
  const w = await world(t, { run3C: true });
  const { imageId } = await w.image();
  const c = w.names.controlSandbox;
  const send = (body) => raw(w.guard, 'POST', '/api/sandboxes', { name: c, image_id: imageId, network: { egress: { default: 'allow' } }, ...body });
  for (const [body, why] of [[{}, /max_ttl_seconds of at most 900/], [{ max_ttl_seconds: 901 }, /max_ttl_seconds/], [{ max_ttl_seconds: 0 }, /max_ttl_seconds/],
    [{ max_ttl_seconds: '600' }, /max_ttl_seconds/], [{ max_ttl_seconds: 600, idle_ttl_seconds: 3600 }, /idle_ttl_seconds of at most 300/],
    [{ max_ttl_seconds: 600, vcpu_count: 8 }, /vcpu_count of at most 2/], [{ max_ttl_seconds: 600, mem_size_mib: 16384 }, /mem_size_mib of at most 4096/]]) {
    const r = await send(body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.match(await r.text(), why);
  }
  assert.equal((await send({ max_ttl_seconds: 900, idle_ttl_seconds: 300, vcpu_count: 2, mem_size_mib: 4096 })).status, 202);
});

test('guard, control C: a disk of this run may not go into C either', async (t) => {
  const w = await world(t, { run3C: true });
  const { imageId } = await w.image();
  const disk = await w.api.createDisk({ name: w.names.disks[0] });
  const r = await raw(w.guard, 'POST', '/api/sandboxes', { name: w.names.controlSandbox, image_id: imageId, network: { egress: { default: 'allow' } },
    max_ttl_seconds: 600, mounts: [{ disk_id: disk.diskId ?? disk.id, path: GUEST.home }] });
  assert.equal(r.status, 403);
  assert.match(await r.text(), /is not planned for sandbox/);
});

test('guard, control C: Archil refusing it for the plan is passed on, and nothing else is created after', async (t) => {
  const w = await world(t, { run3C: true, intercept: ({ method, path: p, body }) => (method === 'POST' && p === '/api/sandboxes' && body?.network?.egress?.default === 'allow'
    ? { status: 403, json: { success: false, error: 'Your plan does not allow this network policy', code: 'sandbox_network_plan_required' } } : null) });
  const { imageId } = await w.image();
  const c = w.names.controlSandbox;
  const r = await raw(w.guard, 'POST', '/api/sandboxes', { name: c, image_id: imageId, max_ttl_seconds: 600, network: { egress: { default: 'allow' } } });
  assert.equal(r.status, 403);
  assert.match(await r.text(), /sandbox_network_plan_required/);
  assert.deepEqual(w.guard.halted(), { level: 'refused', why: `sandbox ${c}: HTTP 403 sandbox_network_plan_required` });
  assert.deepEqual(w.journal.entries.filter((e) => e.name === c).map(({ op }) => op), ['intent', 'refused']);
  await assert.rejects(w.api.createDisk({ name: w.names.disks[0] }), /stopped/);
});

test('run 3 evidence and map, control C: made means its rows pass on the recorded C; refused for the plan is inconclusive, never a pass', () => {
  const names = planNames({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', run3: [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()] });
  const c = names.controlSandbox;
  const halt = { level: 'refused', why: `sandbox ${c}: HTTP 403 sandbox_network_plan_required` };
  const made = (kind, name) => [{ op: 'intent', kind, name }, { op: 'created', kind, name, id: name }];
  const base = () => [...names.disks.map((n) => made('disk', n)), ...names.sandboxes.filter((n) => n !== c).map((n) => made('sandbox', n)), made('image', 'img')].flat();
  const seed = { op: 'call', method: 'POST', path: '/api/disks/dsk-1/exec', status: 200 };
  const createdC = () => [...made('image', 'img'), ...made('sandbox', c), ...base().filter((e) => e.kind !== 'image'), seed];
  const refusal = (why = 'HTTP 403 sandbox_network_plan_required') => [{ op: 'intent', kind: 'sandbox', name: c }, { op: 'refused', kind: 'sandbox', name: c, why }];
  const check = (entries, halted = null, refused = []) => run3Evidence({ file: () => '/nonexistent', names, journal: { entries, pending: () => [] }, guard: { halted: () => halted, refused } })
    .filter((x) => x !== 'no outcome map');
  assert.deepEqual(check(createdC()), []);
  assert.match(check(base().concat(seed)).join(), /not exactly the planned 3/, 'C neither made nor refused');
  // C first, refused for the plan: the run stopped there. Inconclusive, the only reason, and never empty (a pass).
  const stopped = check([...made('image', 'img'), ...refusal()], halt);
  assert.equal(stopped.length, 1);
  assert.match(stopped[0], /^inconclusive: Archil refused control C/);
  assert.match(check([...made('image', 'img'), ...refusal(), ...made('disk', names.disks[0])], halt).join(), /did not stop cleanly/, 'nothing else may be made');
  assert.match(check([...base(), ...refusal(), seed], halt).join(), /did not stop cleanly/, 'A and B after a refusal is not a clean stop');
  assert.match(check([...made('image', 'img'), ...refusal()], { ...halt, level: 'unclear' }).join(), /did not stop cleanly/);
  assert.match(check([...made('image', 'img'), ...refusal()], halt, ['x']).join(), /did not stop cleanly/);
  const other = check([...made('image', 'img'), ...refusal('HTTP 403 forbidden')], { ...halt, why: `sandbox ${c}: HTTP 403 forbidden` });
  assert.ok(!other.some((x) => x.startsWith('inconclusive')), 'any other refusal is an error');
  assert.match(other.join(), /stopped the run/);
  assert.match(check(createdC(), halt).join(), /stopped the run/, 'C was made, so a halt is a halt');

  const ids = names.disks.map((n) => n);
  const row = 'egress control C anthropic';
  const map = (cId = c) => { const m = goodMap('n', ids.slice(0, 3), ids.slice(3)); m.verdict.outcomes[row] = 'pass: reached'; m.evidence.controlC = { sandboxId: cId }; return m; };
  const faults = (m, entries = createdC()) => run3MapFaults(m, { journal: { entries }, names }).join('\n');
  assert.equal(faults(map()), '');
  const inconclusive = map(); inconclusive.verdict.outcomes[row] = 'inconclusive: no answer';
  assert.match(faults(inconclusive), /not passed: egress control C anthropic/);
  const noRows = map(); delete noRows.verdict.outcomes[row];
  assert.match(faults(noRows), /control C's rows are not exactly/);
  const extra = map(); extra.verdict.outcomes['egress control C example.com'] = 'pass: reached';
  assert.match(faults(extra), /control C's rows are not exactly/, 'no other C rows');
  assert.match(faults(map('sbx-other')), /control C is not the sandbox recorded/);
  assert.match(faults(map(null)), /control C is not the sandbox recorded/);
  const noC = map(); delete noC.evidence.controlC;
  assert.match(faults(noC), /control C is not the sandbox recorded/);
  assert.match(faults(map(), [...made('image', 'img'), ...refusal()]), /control C is not the sandbox recorded/, 'a map claiming C after a refusal');
  const noCPlan = planNames({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', run3: [randomUUID(), randomUUID(), randomUUID(), randomUUID()] });
  const without = run3MapFaults(map(), { journal: { entries: [] }, names: noCPlan }).join('\n');
  assert.match(without, /rows for control C, which this plan has not/);
  assert.match(without, /has a control C, which this plan has not/);
});

test('guard, control C: commands run in C over its connection, with no mounts', async (t) => {
  const w = await world(t, { run3C: true });
  const { imageId } = await w.image();
  const r = await raw(w.guard, 'POST', '/api/sandboxes', { name: w.names.controlSandbox, image_id: imageId, max_ttl_seconds: 600, network: { egress: { default: 'allow' } }, mounts: [] });
  assert.equal(r.status, 202);
  const id = w.journal.open().find(({ name }) => name === w.names.controlSandbox).id;
  const conn = await raw(w.guard, 'POST', `/api/sandboxes/${id}/connections`);
  assert.ok(conn.status < 300, `connection: ${conn.status} ${await conn.text()}`);
  assert.deepEqual(w.guard.refused, []);
});
