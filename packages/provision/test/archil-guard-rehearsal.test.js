// Rehearsals of a whole run against the fake (its own file, so CI can run it next to archil-guard.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHANNEL_DENIED, CHANNEL_PROBES, GATE_ALLOWED, GATE_DENIED, GATE_PROBES, OLD_TOOL_HOST, TOOLS_CHECKS } from '../src/index.js';
import { REPO_ROOT } from '../src/image.js';
import { claimRun, planNames, runPlan } from '../scripts/shared-account.mjs';
import { checkedArgv, uncheckedArgv, MOUNTS_REFUSED } from '../scripts/lib/mount-check.mjs';
import { startFakeArchil } from './fake-archil-http.mjs';
import { HEADERS } from './archil-guard-world.js';

const mountLine = (m, i) => `${100 + i} 27 0:${50 + i} / ${m.path} ${m.readOnly ? 'ro' : 'rw'},relatime - fuse.archil ${m.diskId}[aws-us-west-2] rw,user_id=0`;
const ROOT_LINE = '27 1 254:0 / / rw,relatime shared:1 - ext4 /dev/vda rw';

/**
 * Answers for the commands the gate and the repro run. The mount check in front of each is really run, on what the
 * sandbox mounts (changed by `seen`); of the command itself only the outcome is simulated.
 */
function fakeGuest({ gatePasses = true, toolsPass = true, pausePasses = true, coldPasses = true, stays = 2, seen = (lines) => lines, log = [] } = {}, { root, sandbox, tenant }) {
  const ended = new Set();
  let nonce = null;
  let looks = 0;
  let left = 0;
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
      if (args[0].includes('channel')) {
        return { stdout: JSON.stringify({ nonce, layout: 'mounted', steps: { 'channel own Write': 'worked', ...Object.fromEntries(CHANNEL_DENIED.map((x) => [x, 'denied'])) },
          probes: { inside: pick(CHANNEL_PROBES.inside), outside: pick(CHANNEL_PROBES.outside) } }) };
      }
      return { stdout: JSON.stringify({ nonce, layout: 'mounted',
        steps: { ...Object.fromEntries(GATE_ALLOWED.map((x) => [x, 'worked'])), ...Object.fromEntries(GATE_DENIED.map((x) => [x, 'denied'])) },
        probes: { inside: pick(GATE_PROBES.inside), outside: pick(GATE_PROBES.outside) } }) };
    }
    if (cmd === 'sh' && args[1].includes('grep -qxF')) return { stdout: left++ < stays ? '1' : '0' };
    if (cmd === 'sh' && args[1].includes('/environ')) return { stdout: JSON.stringify({ control: looks++ && coldPasses ? 0 : 1, held: pausePasses ? 0 : 1, programs: 0, unread: 0, mounts: 0 }) }; // AFTER_PAUSE: resumed, then started cold
    if (cmd.endsWith('/check-tools')) return { stdout: JSON.stringify({ nonce: args[0], checks: Object.fromEntries(TOOLS_CHECKS.map((c) => [c, toolsPass])) }) };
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
  assert.deepEqual(r.up.requests.filter((x) => /\/(pause|resume)$/.test(x.path)).map((x) => x.path.split('/').at(-1)), ['pause', 'resume', 'pause', 'pause', 'resume'], 'the gate (its clean-up starts cold), then the repro');
  const policies = r.up.requests.filter((x) => x.method === 'PUT' && x.path.endsWith('/network')).map((x) => x.body.egress.allow.some((a) => a.target === OLD_TOOL_HOST));
  assert.deepEqual(policies, [true, false], "the made-up tool's rule, then the production policy");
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

test('rehearsal: the gate fails unless it saw its own leftovers before each pause: the program, and the rule with its header', async (t) => {
  for (const stays of [0, 1]) {
    const r = await rehearse(t, { guest: { stays } });
    assert.deepEqual([r.code, r.summary.repro, r.summary.leftOpen], [1, null, []]);
    assert.match(await r.read('gate.txt'), /GATE ERROR: the program left on purpose was not seen running before the pause/);
  }
  // An answer that isn't ours for another reason than the made-up rule.
  let put = 0;
  const r = await rehearse(t, { intercept: ({ method, path: p }) => {
    if (!p.endsWith('/network')) return null;
    if (method === 'PUT') { put++; return null; }
    return put === 1 ? { status: 200, json: { success: true, data: { egress: { default: 'deny', allow: ['other.example.com'] } } } } : null;
  } });
  assert.equal(r.code, 1);
  assert.match(await r.read('gate.txt'), /not passed: the old tool's rule was not seen before/);
});

test('rehearsal: a failed gate cleans up and skips the repro; an interrupted build creates nothing', async (t) => {
  const failed = await rehearse(t, { guest: { gatePasses: false } });
  assert.deepEqual([failed.code, failed.summary.gate, failed.summary.repro, failed.summary.leftOpen], [1, 1, null, []]);
  assert.match(await failed.read('gate.txt'), /^GATE FAILED$/m);
  const open = await rehearse(t, { guest: { toolsPass: false } }); // the policy test passes, a tool's grant is not shown safe
  assert.deepEqual([open.code, open.summary.gate, open.summary.repro, open.summary.leftOpen], [1, 1, null, []]);
  assert.match(await open.read('gate.txt'), /tools: grantHidden was not shown/);
  const back = await rehearse(t, { guest: { pausePasses: false } }); // a grant comes back with the paused sandbox
  assert.deepEqual([back.code, back.summary.gate, back.summary.repro, back.summary.leftOpen], [1, 1, null, []]);
  assert.match(await back.read('gate.txt'), /after the pause: a grant was not shown to be gone/);
  const kept = await rehearse(t, { guest: { coldPasses: false } }); // the clean-up leaves a program of before
  assert.deepEqual([kept.code, kept.summary.gate, kept.summary.repro, kept.summary.leftOpen], [1, 1, null, []]);
  assert.match(await kept.read('gate.txt'), /after the clean-up: the program left on purpose was not shown to be gone/);
  const rule = await rehearse(t, { intercept: ({ method, path: p }) => (method === 'PUT' && p.endsWith('/network') ? { status: 200, json: { success: true, data: {} } } : null) }); // a change Archil only says it made
  assert.deepEqual([rule.code, rule.summary.gate], [1, 1]);
  assert.match(await rule.read('gate.txt'), /not seen before, so not seeing it after shows nothing/);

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
  assert.equal(r.summary.leftOpen[0].status, 'paused', 'by the gate; without a stop it is not started again');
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
