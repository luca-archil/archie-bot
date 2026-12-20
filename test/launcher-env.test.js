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
