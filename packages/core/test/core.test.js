import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, assertImplements, SURFACE_METHODS, PROVIDER_METHODS } from '@archie/core';

test('loadConfig: defaults and undecided inputs reported as missing', () => {
  const c = loadConfig({});
  assert.equal(c.gateway.port, 8080);
  assert.match(c.databaseUrl, /^postgres:\/\//);
  assert.deepEqual(c.missing, ['ARCHIL_REGION', 'ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_WEB_URL', 'SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID', 'DISCORD_APP_ID']);
  assert.ok(Object.isFrozen(c));
  assert.deepEqual(c.runtime, { model: 'claude-opus-5-5', effort: 'medium' });
});

test('loadConfig: reads env and rejects a bad port', () => {
  const c = loadConfig({ PORT: '9000', ARCHIL_REGION: 'aws-us-west-2', DATABASE_URL: 'postgres://x/y' });
  assert.equal(c.gateway.port, 9000);
  assert.equal(c.archil.region, 'aws-us-west-2');
  assert.equal(c.databaseUrl, 'postgres://x/y');
  assert.ok(!c.missing.includes('ARCHIL_REGION'));
  assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
  assert.equal(loadConfig({ ARCHIE_EFFORT: 'high' }).runtime.effort, 'high');
  assert.throws(() => loadConfig({ ARCHIE_EFFORT: 'extreme' }), /ARCHIE_EFFORT/);
  assert.equal(loadConfig({ ARCHIE_WEB_URL: 'https://archie.example.com/' }).web.origin, 'https://archie.example.com');
  assert.equal(loadConfig({ ARCHIE_WEB_URL: 'http://localhost:8081' }).web.origin, 'http://localhost:8081');
  for (const bad of ['http://archie.example.com', 'https://a.example/path', 'https://u:p@a.example', 'archie']) {
    assert.throws(() => loadConfig({ ARCHIE_WEB_URL: bad }), /ARCHIE_WEB_URL/, bad);
  }
});

test('assertImplements: accepts complete adapters, names what is missing', () => {
  const surface = { name: 'fake', receive: async () => null, parts: (x) => [x], reply: async () => ({}), edit: async () => {}, whisper: async () => {}, dm: async () => ({}) };
  assert.equal(assertImplements('Surface', surface, SURFACE_METHODS), surface);
  assert.throws(() => assertImplements('Surface', { name: 'half', receive() {} }, SURFACE_METHODS), /missing parts, reply, edit, whisper, dm/);
  assert.throws(() => assertImplements('Provider', { step() {} }, PROVIDER_METHODS), /missing name/);
  assert.throws(() => assertImplements('Provider', { name: 'p', run() {} }, PROVIDER_METHODS), /missing step/);
});
