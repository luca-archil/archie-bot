import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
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
