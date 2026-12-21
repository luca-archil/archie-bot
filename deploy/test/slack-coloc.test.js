import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { USERS } from '../isolate.js';
import { forApp } from '../start.js';
import { SLACK_ROLES, databaseVar, fileVar, prepareSlackSecrets, slackChildEnv } from '../slack-coloc.js';
import { runProbe } from '../probe-slack-coloc.js';

const ALL = {
  PATH: '/bin', NODE_ENV: 'production', ARCHIL_API_KEY: 'k', ARCHIE_VAULT_KEY: 'v', SLACK_SIGNING_SECRET: 's', DISCORD_BOT_TOKEN: 'd',
  ...Object.fromEntries(Object.keys(SLACK_ROLES).flatMap((r) => [[fileVar(r), `/f/${r}`], [databaseVar(r), `postgres://${r}`]])),
};

test('the three Slack programs have their own users and groups, distinct from the existing ones and from each other', () => {
  const ids = Object.values(USERS).map((u) => u.uid);
  assert.equal(new Set(ids).size, ids.length);
  const gids = Object.entries(USERS).filter(([n]) => n.startsWith('slack')).map(([, u]) => u.gid);
  assert.equal(new Set(gids).size, 3);
  for (const name of Object.values(SLACK_ROLES)) assert.deepEqual(USERS[name].groups, []);
});

test('a program is started with its own file path and database login and nothing else secret', () => {
  for (const role of Object.keys(SLACK_ROLES)) {
    const env = slackChildEnv(role, ALL);
    assert.deepEqual(Object.keys(env).sort(), ['NODE_ENV', 'PATH', databaseVar(role), fileVar(role)].sort());
    for (const other of Object.keys(SLACK_ROLES).filter((o) => o !== role)) assert.ok(!(fileVar(other) in env) && !(databaseVar(other) in env));
  }
  assert.throws(() => slackChildEnv('gateway', ALL), /unknown Slack program/);
  assert.throws(() => slackChildEnv('__proto__', ALL), /unknown Slack program/);
});

test('the files are prepared only as root, and the probe fails closed without it', async () => {
  const env = {};
  await assert.rejects(prepareSlackSecrets({ env, secrets: {}, dataDir: tmpdir(), getuid: () => 1000 }), /only be prepared as root/);
  assert.deepEqual(env, {});
  // As if root: on the same device as the data disk it is refused before anything is made, and nothing is set.
  await assert.rejects(prepareSlackSecrets({ env, secrets: {}, dataDir: tmpdir(), runtime: tmpdir(), getuid: () => 0 }), /on the data disk/);
  await assert.rejects(prepareSlackSecrets({ env, secrets: {}, getuid: () => 0 }), /must be named/);
  assert.deepEqual(env, {});
  if (process.getuid?.() !== 0) {
    const lines = [];
    assert.equal(await runProbe({ log: (l) => lines.push(l) }), false);
    assert.deepEqual(lines, ['probe: FAIL started as root']);
    const r = spawnSync(process.execPath, [new URL('../probe-slack-coloc.js', import.meta.url).pathname], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /probe: FAILED/);
  }
});

test('web and worker never get the Slack programs\' file paths or database logins, with users separated or not', () => {
  const env = { ...ALL, ARCHIE_SECRET_OTHER: 'x', ARCHIE_VAULT_KEY: 'v' };
  for (const separate of [false, true]) {
    for (const name of ['web', 'worker', 'gateway']) {
      const got = forApp(name, env, [], separate);
      assert.deepEqual(Object.keys(got).filter((k) => /^ARCHIE_SLACK_(RECEIVER|SENDER|MANAGER)_/.test(k)), [], `${name} separate=${separate}`);
    }
  }
  assert.ok('ARCHIE_VAULT_KEY' in forApp('web', env, [], true), 'the filter removes only the Slack programs\' names');
});

test('the gateway never gets a Slack program\'s names, even when they are listed as extras', () => {
  const env = { ...ALL, ARCHIE_VAULT_KEY: 'v' };
  const extras = Object.keys(ALL).filter((k) => /^ARCHIE_SLACK_/.test(k));
  assert.ok(extras.length);
  for (const separate of [false, true]) {
    const got = forApp('gateway', env, extras, separate);
    assert.deepEqual(Object.keys(got).filter((k) => /^ARCHIE_SLACK_(RECEIVER|SENDER|MANAGER)_/.test(k)), [], `separate=${separate}`);
  }
});

test('a failed setup removes what it made; if that fails too, it says so and names the folder', async () => {
  const runtime = await mkdtemp(join(tmpdir(), 'coloc-test-'));
  const data = '/dev/shm'; // another device than the runtime folder, as the data disk is
  try {
    const base = { env: {}, secrets: { receiver: 'a', sender: 'b', manager: 'c' }, dataDir: data, runtime, getuid: () => 0, trusted: async () => {}, chownParent: async () => {} };
    // As a non-root user the owner change of the first file fails: the later step that fails.
    const env = {};
    await assert.rejects(prepareSlackSecrets({ ...base, env }), (e) => !e.leftover);
    assert.deepEqual(await readdir(runtime), [], 'removed');
    assert.deepEqual(env, {}, 'no path is published');
    const err = await prepareSlackSecrets({ ...base, remove: async () => { throw new Error('busy'); } }).catch((e) => e);
    assert.match(err.message, /cleanup is incomplete, remove /);
    assert.equal(err.leftover, join(runtime, (await readdir(runtime))[0]));
    assert.ok(err.cause, 'the first error is kept');
    assert.ok(!err.message.includes('a') || !/secret-value/.test(err.message));
  } finally { await rm(runtime, { recursive: true, force: true }); }
});

test('the probe reports an incomplete cleanup with the folder to remove, and fails', async () => {
  const { runProbe } = await import('../probe-slack-coloc.js');
  const lines = [];
  const prepare = async () => { throw Object.assign(new Error('Slack program files: setup failed and cleanup is incomplete, remove /run/archie-slack-x'), { leftover: '/run/archie-slack-x' }); };
  const ok = await runProbe({ env: { ARCHIE_VAULT_FILE: '/data/vault.json' }, log: (l) => lines.push(l), getuid: () => 0, prepare });
  assert.equal(ok, false);
  assert.ok(lines.some((l) => l.includes('/run/archie-slack-x') && /cleanup is incomplete/.test(l)), lines.join('\n'));
});
