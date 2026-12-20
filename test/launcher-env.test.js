// Each process gets only the secrets it uses: the gateway, which faces the internet, has an allowlist.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GATEWAY_ENV, forApp } from '../deploy/start.js';

const env = {
  PATH: '/bin', DATABASE_URL: 'x', ARCHIE_VAULT_KEY: 'k', ARCHIE_VAULT_FILE: 'f', ARCHIE_DISCORD_KEY: 'd', ARCHIE_DISCORD_FILE: 'df',
  ARCHIE_BACKUP_DIR: 'b', ARCHIE_BACKUP_KEY: 'bk', DISCORD_BOT_TOKEN: 't', ARCHIL_API_KEY: 'the-real-key', ANTHROPIC_API_KEY: 'a',
  SLACK_CLIENT_SECRET: 's', DISCORD_CLIENT_SECRET: 'c', SOME_SECRET_ADDED_LATER: 'z', SLACK_SIGNING_SECRET: 'ss', SLACK_BOT_TOKEN: 'sb',
};

test('the gateway gets exactly the names it reads and a stand-in for the Archil key, never the key', () => {
  const gateway = forApp('gateway', env);
  assert.deepEqual(Object.keys(gateway).sort(), ['ARCHIE_DISCORD_FILE', 'ARCHIE_DISCORD_KEY', 'ARCHIL_API_KEY', 'DATABASE_URL', 'DISCORD_BOT_TOKEN', 'PATH', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET']);
  assert.notEqual(gateway.ARCHIL_API_KEY, 'the-real-key');
  for (const k of ['ARCHIE_VAULT_KEY', 'ARCHIE_VAULT_FILE', 'ARCHIE_BACKUP_DIR', 'ARCHIE_BACKUP_KEY', 'ANTHROPIC_API_KEY', 'SLACK_CLIENT_SECRET', 'DISCORD_CLIENT_SECRET', 'SOME_SECRET_ADDED_LATER']) assert.equal(k in gateway, false, k);
});

test('with no Archil key set the gateway has none either, and its list names no vault, backup or account secret', () => {
  const rest = { ...env };
  delete rest.ARCHIL_API_KEY;
  assert.equal('ARCHIL_API_KEY' in forApp('gateway', rest), false);
  assert.deepEqual(GATEWAY_ENV.filter((k) => /VAULT|BACKUP|ANTHROPIC|CLIENT_SECRET|ARCHIL_API/.test(k)), []);
});

test('the web process and the worker keep the whole environment', () => {
  assert.deepEqual(forApp('web', env), env);
  assert.deepEqual(forApp('worker', env), env);
});

test('separate users: the launcher refuses to start unless it is root, and says why', async () => {
  const { start } = await import('../deploy/start.js');
  assert.throws(() => start({ env: { ARCHIE_SEPARATE_USERS: 'on', PORT: '0' }, getuid: () => 1000 }), /did not start as root/);
  const { prepare } = await import('../deploy/isolate.js');
  await assert.rejects(prepare({ env: {}, getuid: () => 1000 }), /did not start as root/);
  await assert.rejects(prepare({ env: { ARCHIE_VAULT_FILE: '/a/keys.json' }, getuid: () => 0 }), /one directory/);
  await assert.rejects(prepare({ env: { ARCHIE_VAULT_FILE: '/a/keys.json', ARCHIE_DISCORD_FILE: '/b/d.json' }, getuid: () => 0 }), /one directory/);
  await assert.rejects(prepare({ env: { ARCHIE_VAULT_FILE: '/a/keys.json', ARCHIE_DISCORD_FILE: '/a/d.json', ARCHIE_BACKUP_DIR: '/x' }, getuid: () => 0 }), /BACKUP_DIR/);
});

test('separate users: each program has its own user and group, only the gateway is missing the connector group, and none shares', async () => {
  const { USERS, GROUPS } = await import('../deploy/isolate.js');
  const names = ['gateway', 'web', 'worker', 'supervisor'];
  assert.equal(new Set(names.map((n) => USERS[n].uid)).size, 4);
  assert.equal(new Set(names.map((n) => USERS[n].gid)).size, 4);
  assert.deepEqual(USERS.gateway.groups, [GROUPS.discord], 'the gateway reads the Discord vault and nothing else');
  assert.deepEqual(USERS.supervisor.groups, []);
  for (const n of ['web', 'worker']) assert.deepEqual([...USERS[n].groups].sort(), [GROUPS.discord, GROUPS.connector, GROUPS.data].sort());
});

test('separate users: giving up root is proved (no way back, no capability), and a failure stops everything', async () => {
  const { drop } = await import('../deploy/isolate.js');
  const calls = [];
  const me = process.getuid();
  const proc = {
    setgroups: (g) => calls.push(['groups', g]), setgid: (g) => calls.push(['gid', g]), setuid: (u) => { calls.push(['uid', u]); if (u === 0 && calls.some((c) => c[0] === 'uid' && c[1] !== 0)) throw new Error('EPERM'); },
    getuid: () => me, geteuid: () => me, getgid: () => process.getgid(), getegid: () => process.getegid(),
  };
  if (me !== 0) {
    await drop({ uid: me, gid: process.getgid(), groups: [] }, proc);
    assert.deepEqual(calls.map((c) => c[0]), ['groups', 'gid', 'uid', 'uid']);
  }
  // A process that can go back to root is refused.
  await assert.rejects(drop({ uid: me, gid: process.getgid(), groups: [] }, { ...proc, setuid: () => {} }), /could not give up root/);
});

test('separate users: web and worker get a list too (families of names), and the gateway still the shorter one', async () => {
  const { forApp } = await import('../deploy/start.js');
  const env = { PATH: '/bin', DATABASE_URL: 'x', ARCHIE_VAULT_KEY: 'k', ARCHIE_SEPARATE_USERS: 'on', SLACK_CLIENT_SECRET: 's', ARCHIL_API_KEY: 'a', RANDOM_THING: '1', AWS_SECRET_ACCESS_KEY: 'z' };
  for (const name of ['web', 'worker']) {
    const got = forApp(name, env, [], true);
    assert.equal(got.RANDOM_THING, undefined);
    assert.equal(got.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(got.ARCHIE_SEPARATE_USERS, undefined);
    assert.equal(got.ARCHIE_VAULT_KEY, 'k');
  }
  assert.equal(forApp('gateway', env, [], true).ARCHIE_VAULT_KEY, undefined);
  assert.deepEqual(forApp('web', env), env, 'without separate users nothing changes');
});
