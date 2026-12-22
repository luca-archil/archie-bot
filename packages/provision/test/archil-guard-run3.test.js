// Run 3 and control C (its own file, so CI can run it next to archil-guard.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GUEST, DEFAULT_NETWORK } from '../src/index.js';
import { REPO_ROOT } from '../src/image.js';
import { claimRun, planNames, runPlan, run3Evidence, run3MapFaults, RUN3_OUTCOMES, RUN3_COVERED } from '../scripts/shared-account.mjs';
import { startFakeArchil } from './fake-archil-http.mjs';
import { world, raw } from './archil-guard-world.js';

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
