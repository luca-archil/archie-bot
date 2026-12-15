import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, assertImplements, SURFACE_METHODS, PROVIDER_METHODS } from '@archie/core';

test('loadConfig: defaults and undecided inputs reported as missing', () => {
  const c = loadConfig({});
  assert.equal(c.gateway.port, 8080);
  assert.match(c.databaseUrl, /^postgres:\/\//);
  assert.deepEqual(c.missing, ['ARCHIL_REGION', 'SLACK_APP_ID', 'DISCORD_APP_ID']);
  assert.ok(Object.isFrozen(c));
});

test('loadConfig: reads env and rejects a bad port', () => {
  const c = loadConfig({ PORT: '9000', ARCHIL_REGION: 'aws-us-west-2', DATABASE_URL: 'postgres://x/y' });
  assert.equal(c.gateway.port, 9000);
  assert.equal(c.archil.region, 'aws-us-west-2');
  assert.equal(c.databaseUrl, 'postgres://x/y');
  assert.ok(!c.missing.includes('ARCHIL_REGION'));
  assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
});

test('assertImplements: accepts complete adapters, names what is missing', () => {
  const surface = { name: 'fake', receive: async () => null, reply: async () => ({}), dm: async () => ({}) };
  assert.equal(assertImplements('Surface', surface, SURFACE_METHODS), surface);
  assert.throws(() => assertImplements('Surface', { name: 'half', receive() {} }, SURFACE_METHODS), /missing reply, dm/);
  assert.throws(() => assertImplements('Provider', { run() {} }, PROVIDER_METHODS), /missing name/);
});
