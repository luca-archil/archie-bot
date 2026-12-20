// Each process gets only the secrets it uses: the gateway, which faces the internet, has no connector vault.
import test from 'node:test';
import assert from 'node:assert/strict';
import { forApp } from '../deploy/start.js';

const env = { DATABASE_URL: 'x', ARCHIE_VAULT_KEY: 'k', ARCHIE_VAULT_FILE: 'f', ARCHIE_DISCORD_KEY: 'd', ARCHIE_DISCORD_FILE: 'df', ARCHIE_BACKUP_DIR: 'b', ARCHIE_BACKUP_KEY: 'bk', DISCORD_BOT_TOKEN: 't' };

test('the gateway has no connector vault key or file and no backup, but has the Discord vault to read', () => {
  const gateway = forApp('gateway', env);
  for (const k of ['ARCHIE_VAULT_KEY', 'ARCHIE_VAULT_FILE', 'ARCHIE_BACKUP_DIR', 'ARCHIE_BACKUP_KEY']) assert.equal(k in gateway, false, k);
  for (const k of ['DATABASE_URL', 'ARCHIE_DISCORD_KEY', 'ARCHIE_DISCORD_FILE', 'DISCORD_BOT_TOKEN']) assert.equal(k in gateway, true, k);
});

test('the web process and the worker keep what they used', () => {
  assert.deepEqual(forApp('web', env), env);
  assert.deepEqual(forApp('worker', env), env);
});
