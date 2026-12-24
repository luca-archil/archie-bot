import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FILE_SECRETS, addSecret, fingerprintOf, isSecretsKey, openSecrets, readSecrets, secretsFileName, secretsHeaders, secretsKeyOf } from '../secrets-file.js';

const vaultKey = randomBytes(32).toString('base64');
const key = secretsKeyOf(vaultKey);
const refused = { code: 'SECRETS_FILE' };
const open = (bytes, by = vaultKey) => openSecrets(bytes, fingerprintOf(bytes), by);

test('a value sealed with the public key opens only with the vault key, and an earlier one is carried over as it is', () => {
  assert.ok(isSecretsKey(key));
  assert.equal(secretsKeyOf(vaultKey), key, 'the same key at every start');
  assert.equal(secretsKeyOf('short'), undefined);
  const one = addSecret(null, key, 'SLACK_SIGNING_SECRET', 'first-value');
  const two = addSecret(one, key, 'ARCHIL_API_KEY', 'second-value');
  assert.deepEqual(open(two), { SLACK_SIGNING_SECRET: 'first-value', ARCHIL_API_KEY: 'second-value' });
  assert.equal(JSON.parse(two).values.SLACK_SIGNING_SECRET, JSON.parse(one).values.SLACK_SIGNING_SECRET);
  assert.deepEqual(open(addSecret(two, key, 'ARCHIL_API_KEY', 'third-value')), { SLACK_SIGNING_SECRET: 'first-value', ARCHIL_API_KEY: 'third-value' });
  assert.ok(!/first-value|second-value/.test(two.toString()));
  assert.notDeepEqual(addSecret(null, key, 'ARCHIL_API_KEY', 'x'), addSecret(null, key, 'ARCHIL_API_KEY', 'x'), 'the same value never looks the same');
  assert.throws(() => open(two, randomBytes(32).toString('base64')), refused);
  assert.throws(() => openSecrets(two, fingerprintOf(two), undefined), refused);
});

test('a changed file, a value under another name and a name that does not belong there are refused, and never with a value', () => {
  const bytes = addSecret(null, key, 'SLACK_CLIENT_SECRET', 'the-value');
  assert.throws(() => openSecrets(bytes, 'a'.repeat(64), vaultKey), refused);
  const { values } = JSON.parse(bytes);
  const sealed = values.SLACK_CLIENT_SECRET;
  const flipped = Buffer.from(sealed, 'base64');
  flipped[50] ^= 1;
  for (const file of [{ version: 1, values: { SLACK_BOT_TOKEN: sealed } }, { version: 1, values: { SLACK_CLIENT_SECRET: flipped.toString('base64') } }, { version: 1, values: { SLACK_CLIENT_SECRET: 'x' } },
    { version: 1, values: { DATABASE_URL: sealed } }, { version: 1, values: {} }, { version: 1, values: null }, { version: 2, values }, null]) {
    assert.throws(() => open(Buffer.from(JSON.stringify(file))), (error) => error.code === 'SECRETS_FILE' && !error.message.includes('the-value'));
  }
  assert.throws(() => open(Buffer.from('not json')), refused);
  for (const name of ['ARCHIE_VAULT_KEY', 'ARCHIE_DISCORD_KEY', 'DATABASE_URL', 'NODE_OPTIONS', '__proto__']) {
    assert.ok(!FILE_SECRETS.includes(name));
    assert.throws(() => addSecret(null, key, name, 'x'), refused);
  }
  assert.throws(() => addSecret(null, 'A'.repeat(42), 'ARCHIL_API_KEY', 'x'), refused);
  assert.throws(() => addSecret(Buffer.from('{}'), key, 'ARCHIL_API_KEY', 'x'), refused);
});

test('the launcher reads exactly the named file: never a link, a huge one or another', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'archie-secrets-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const bytes = addSecret(null, key, 'SLACK_BOT_TOKEN', 'the-value');
  const fingerprint = fingerprintOf(bytes);
  const path = join(folder, secretsFileName(fingerprint));
  const read = () => readSecrets({ folder, fingerprint, vaultKey });
  await assert.rejects(read(), refused);
  await writeFile(path, bytes);
  assert.deepEqual(await read(), { SLACK_BOT_TOKEN: 'the-value' });
  await rename(path, join(folder, 'elsewhere'));
  await symlink(join(folder, 'elsewhere'), path);
  await assert.rejects(read(), refused);
  await rm(path);
  await writeFile(path, Buffer.concat([bytes, Buffer.alloc(17 * 1024, 32)]));
  await assert.rejects(read(), refused);
});

test('the public key is said only to an asker with a number of its own', () => {
  const nonce = 'b'.repeat(32);
  assert.deepEqual(secretsHeaders({ key, start: 's', nonce }), { 'cache-control': 'no-store', 'x-archie-nonce': nonce, 'x-archie-secrets-key': key, 'x-archie-secrets-file': 'none', 'x-archie-secrets-start': 's' });
  assert.equal(secretsHeaders({ key, file: 'c'.repeat(64), nonce })['x-archie-secrets-file'], 'c'.repeat(64));
  for (const said of [{ key }, { key, nonce: 'x' }, { nonce }]) assert.deepEqual(secretsHeaders(said), {});
});
