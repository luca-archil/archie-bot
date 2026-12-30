// The practice run for shared folders, against fakes: what its plan may make, that it passes when all is well, and that it doesn't
// when Claude reached something it may not, or not what it should.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GUEST } from '../src/index.js';
import { REPO_ROOT } from '../src/image.js';
import { claimRun, planNames, runPlan } from '../scripts/shared-account.mjs';
import { uncheckedArgv } from '../scripts/lib/mount-check.mjs';
import { claudeSource, faults, pretendGuest, REFUSED, step, stepsFile } from '../scripts/lib/shared-folders-steps.mjs';
import { startFakeArchil } from './fake-archil-http.mjs';

const newPlan = () => ({ runId: 'ab'.repeat(8), region: 'aws-us-west-2', shared: [randomUUID(), randomUUID(), randomUUID(), randomUUID()] });

test('its plan: six disks, each in the one sandbox at its own place, and no profile to write', () => {
  const plan = newPlan();
  const names = planNames(plan);
  const [user, ...bots] = plan.shared;
  assert.deepEqual(names.sandboxes, [`archie-share-s-${user}`]);
  assert.deepEqual(names.mounts[names.sandboxes[0]], {
    [`archie-share-h-${user}`]: { path: GUEST.home, readOnly: false }, [`archie-share-u-${user}`]: { path: GUEST.user, readOnly: true },
    ...Object.fromEntries(bots.map((b) => [`archie-share-b-${b}`, { path: `${GUEST.bots}/${b}`, readOnly: false }])),
    [`archie-share-f-${user}`]: { path: GUEST.shared, readOnly: false },
  });
  assert.deepEqual([names.disks.length, names.profileDisks], [6, []]);
  assert.throws(() => planNames({ ...plan, shared: plan.shared.slice(1) }), /needs \[user, bot, bot, bot\]/);
  assert.throws(() => planNames({ ...plan, shared: [user, bots[0], bots[0], bots[1]] }), /not distinct/);
  assert.throws(() => planNames({ ...plan, repro: [user, ...bots] }), /no other run/);
});

/** killed: the script is ended, as after its half hour, while a bot answers. */
async function practise(t, { change, timed, killed = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'archie-shared-run-'));
  const pretend = pretendGuest({ change, timed });
  const up = await startFakeArchil({ pageSize: 50, onExec: async ({ command }) => {
    if (killed && command.includes('archie-cc-run')) process.kill(Number(await readFile(path.join(root, 'pid'), 'utf8')));
    return pretend(uncheckedArgv([...command.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1].replaceAll("'\\''", "'"))));
  } });
  t.after(async () => { await up.close(); await rm(root, { recursive: true, force: true }); });
  await up.fake.createDisk({ name: 'tenant' });
  // The same script, with its process id noted.
  if (killed) await writeFile(path.join(root, 'shared-folders-run.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(path.join(root, 'pid'))}, String(process.pid));\nawait import(${JSON.stringify(path.join(REPO_ROOT, 'packages/provision/scripts/shared-folders-run.mjs'))});\n`);
  const plan = newPlan();
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  const dir = claimRun(path.join(root, 'plan.json'), plan);
  const code = await runPlan({ plan, names: planNames(plan), binding: { planSha256: 'p', commit: 'c', region: plan.region, runId: plan.runId }, dir,
    tree: REPO_ROOT, target: up.url, apiKey: 'real-key', say: () => {}, stdio: 'ignore', ...(killed && { scripts: root }) });
  const read = async (f) => JSON.parse(await readFile(path.join(dir, f), 'utf8'));
  return { code, up, summary: await read('summary.json'), report: killed ? null : await read('shared.json') };
}

test('it passes through the guard, makes what the plan says, deletes nothing and stops its sandbox', async (t) => {
  const { code, up, summary, report } = await practise(t);
  assert.deepEqual([report.error, report.mountProblem, summary.blocked, summary.halted, summary.sharedEvidence], [undefined, undefined, [], null, []]);
  assert.equal(code, 0);
  assert.equal(Object.keys(report.undo).length, 5);
  assert.deepEqual(['disks', 'sandboxes', 'images'].map((x) => up.requests.filter((r) => r.method === 'POST' && r.path === `/api/${x}`).length), [6, 1, 1]);
  assert.ok(up.requests.every((r) => r.method !== 'DELETE' && !/disks\/.*exec/.test(r.path)));
  assert.deepEqual(summary.oursLeft.filter((x) => x.kind === 'sandbox').map((x) => x.status), ['stopped']);
});

test('it fails when a bot could read what it may not, and still stops its sandbox', async (t) => {
  const { code, summary, report } = await practise(t, { change: (name, results) => (name === 'C-has-none' ? results.map((r) => (r.is_error ? { ...r, is_error: false, text: 'in reach' } : r)) : results) });
  assert.equal(code, 1);
  assert.match(report.error, /a folder on the disk, Read: should be refused/);
  assert.deepEqual(summary.leftOpen, []);
});

test('killed halfway, its sandbox is stopped all the same, and it never passes', async (t) => {
  const { code, summary } = await practise(t, { killed: true });
  assert.equal(code, 1);
  assert.deepEqual([summary.shared, summary.stopErrors, summary.leftOpen, summary.blocked], [null, [], [], []]);
  assert.deepEqual(summary.oursLeft.filter((x) => x.kind === 'sandbox').map((x) => x.status), ['stopped']);
});

test('a timing whose command failed is no timing', async (t) => {
  const { code, report } = await practise(t, { timed: { stdout: '12\n', exitCode: 1 } });
  assert.equal(code, 1);
  assert.match(report.error, /300 files, all copied: not timed, exited 1/);
  assert.deepEqual(report.undo, {});
});

test('what counts as refused, and as worked', () => {
  const steps = [step.bash('a', 'x', REFUSED), step.bash('b', 'x', { is: 'yes' })];
  const said = (a, b) => faults(steps, [{ tool_use_id: 'toolu_mock_0', is_error: true, text: a }, { tool_use_id: 'toolu_mock_1', is_error: false, text: b }], ['SECRET']);
  assert.deepEqual(said('cat: x: No such file or directory', 'yes\n'), []);
  assert.match(said('Sandbox is required but failed to initialize: not permitted', 'yes')[0], /^a: should be refused/);
  assert.match(said('something else broke', 'yes')[0], /^a: should be refused/);
  assert.match(said('Permission denied', 'yes and more')[0], /^b: should be exactly/);
  assert.match(said('SECRET Permission denied', 'yes')[0], /may not see/);
  assert.deepEqual(faults(steps, null), ['a: no answer', 'b: no answer']);
});

test("the claude it starts plays the steps, with a made-up key and this machine's own address, and notes the answers", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'archie-shared-claude-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // In place of the real one: asks as it does, and answers the tool call it gets.
  await writeFile(path.join(dir, 'real.mjs'), `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('2.1.346'); process.exit(); }
const ask = async (messages) => (await (await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', { method: 'POST', body: JSON.stringify({ tools: [{}], messages }) })).json()).content;
const [call] = await ask([{ role: 'user', content: 'go' }]);
await ask([{ role: 'user', content: 'go' }, { role: 'assistant', content: [call] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: call.input.command + ' ' + process.env.ANTHROPIC_API_KEY + ' ' + new URL(process.env.ANTHROPIC_BASE_URL).hostname }] }]);
`, { mode: 0o700 });
  await writeFile(path.join(dir, 'claude.mjs'), claudeSource(dir, { claude: path.join(dir, 'real.mjs'), mock: path.join(REPO_ROOT, 'runtime-cc/test/mock-api.mjs') }), { mode: 0o700 });
  await writeFile(path.join(dir, 'steps.json'), stepsFile('one', [step.bash('a', 'the command', {})]));
  const run = (...args) => spawnSync(path.join(dir, 'claude.mjs'), args, { encoding: 'utf8' });
  assert.equal(run('--version').stdout, '2.1.346\n');
  assert.equal(run('-p', 'go').status, 0);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'one.json'), 'utf8')), [{ tool_use_id: 'toolu_mock_0', is_error: false, text: 'the command mock-key-not-real 127.0.0.1' }]);
});

test('it refuses to reach Archil without the guard', () => {
  const env = { PATH: process.env.PATH, ARCHIL_API_KEY: 'x' };
  assert.equal(spawnSync(process.execPath, [path.join(REPO_ROOT, 'packages/provision/scripts/shared-folders-run.mjs')], { env }).status, 2);
});
