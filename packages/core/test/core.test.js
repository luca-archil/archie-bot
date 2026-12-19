import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, allowList, assertImplements, SURFACE_METHODS, PROVIDER_METHODS, botIdentity, defaultIcon, ICON, personaProblem, personaValue, renderAgents } from '@archie/core';

test('loadConfig: defaults and undecided inputs reported as missing', () => {
  const c = loadConfig({});
  assert.equal(c.gateway.port, 8080);
  assert.match(c.databaseUrl, /^postgres:\/\//);
  assert.deepEqual(c.missing, ['ARCHIL_API_KEY', 'ARCHIL_REGION', 'ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_WEB_URL', 'SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID', 'DISCORD_APP_ID', 'DISCORD_PUBLIC_KEY', 'ARCHIE_ALLOWED_PEOPLE']);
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

test('loadConfig: bots are ready only with a key and the image that passed, and the key itself is not kept', () => {
  const env = { ARCHIL_API_KEY: 'not-a-real-key', ARCHIL_REGION: 'r', ARCHIE_SANDBOX_IMAGE_ID: 'i', ARCHIE_GATE_PASSED_IMAGE_ID: 'i' };
  const c = loadConfig(env);
  assert.equal(c.archil.ready, true);
  assert.ok(!JSON.stringify(c).includes('not-a-real-key'));
  for (const k of Object.keys(env)) assert.equal(loadConfig({ ...env, [k]: ' ' }).archil.ready, false, k);
  assert.equal(loadConfig({ ...env, ARCHIE_GATE_PASSED_IMAGE_ID: 'other' }).archil.ready, false);
});

test('allowed people: only those listed, and nobody when there is no list', () => {
  const { allowed } = loadConfig({ ARCHIE_ALLOWED_PEOPLE: 'slack:U0123ABC, discord:123456789\nslack:W9' });
  assert.deepEqual(allowed, ['slack:U0123ABC', 'discord:123456789', 'slack:W9']);
  const may = allowList(allowed);
  assert.equal(may({ surface: 'slack', externalUserId: 'U0123ABC' }), true);
  assert.equal(may({ surface: 'discord', externalUserId: '123456789' }), true);
  assert.equal(may({ surface: 'discord', externalUserId: 'U0123ABC' }), false);
  assert.equal(may({ surface: 'slack', externalUserId: 'U0123' }), false);
  for (const nobody of [allowList(), allowList(loadConfig({}).allowed), allowList(loadConfig({ ARCHIE_ALLOWED_PEOPLE: ' , ' }).allowed)]) {
    assert.equal(nobody({ surface: 'slack', externalUserId: 'U0123ABC' }), false);
    assert.equal(nobody({}), false);
  }
  for (const bad of ['U0123ABC', 'slack:*', '*', 'slack:', 'slack:someone', 'discord:U0123ABC', 'teams:U1', 'slack:U1;slack:U2']) {
    assert.throws(() => loadConfig({ ARCHIE_ALLOWED_PEOPLE: bad }), /ARCHIE_ALLOWED_PEOPLE/, bad);
  }
});

test('assertImplements: accepts complete adapters, names what is missing', () => {
  const surface = { name: 'fake', receive: async () => null, answer: (text) => ({ text }), post: async () => ({}), card: async () => ({}), parts: (x) => [x], reply: async () => ({}), edit: async () => {}, whisper: async () => {}, dm: async () => ({}) };
  assert.equal(assertImplements('Surface', surface, SURFACE_METHODS), surface);
  assert.throws(() => assertImplements('Surface', { name: 'half', receive() {} }, SURFACE_METHODS), /missing answer, parts, reply, post, card, edit, whisper, dm/);
  assert.throws(() => assertImplements('Provider', { step() {} }, PROVIDER_METHODS), /missing name/);
  assert.throws(() => assertImplements('Provider', { name: 'p', run() {} }, PROVIDER_METHODS), /missing step/);
});

test('loadConfig: five machines at once unless told otherwise, and nothing that is not a number', () => {
  assert.equal(loadConfig({}).archil.maxMachines, 5);
  assert.equal(loadConfig({ ARCHIE_MAX_MACHINES: '12' }).archil.maxMachines, 12);
  for (const v of ['0', '-1', '2.5', 'many', '1e3', '99999']) assert.throws(() => loadConfig({ ARCHIE_MAX_MACHINES: v }), /ARCHIE_MAX_MACHINES/, v);
});

test('profile writes are off unless ARCHIE_PROFILE_WRITES is on', () => {
  assert.equal(loadConfig({}).profileWrites, false);
  assert.equal(loadConfig({ ARCHIE_PROFILE_WRITES: 'off' }).profileWrites, false);
  assert.equal(loadConfig({ ARCHIE_PROFILE_WRITES: 'on' }).profileWrites, true);
  assert.throws(() => loadConfig({ ARCHIE_PROFILE_WRITES: 'yes' }), /ARCHIE_PROFILE_WRITES must be on or off/);
});

test('a bot\'s identity: its name, and its icon or one picked from its name, the same each time', () => {
  assert.equal(defaultIcon('notes'), defaultIcon('notes'));
  assert.ok(new Set(['notes', 'research', 'groceries', 'news', 'mail', 'tasks'].map(defaultIcon)).size > 1, 'names get different icons');
  for (const name of ['notes', 'ü', '']) assert.match(defaultIcon(name), ICON);
  assert.deepEqual(botIdentity({ name: 'notes', icon: 'owl' }), { name: 'notes', icon: 'owl' });
  assert.deepEqual(botIdentity({ name: 'notes', icon: null }), { name: 'notes', icon: defaultIcon('notes') });
  assert.deepEqual(botIdentity({ name: 'notes', icon: ':owl:' }), { name: 'notes', icon: defaultIcon('notes') });
});

test('persona: a name shows instead of the bot name, fields are checked, and AGENTS.md is the job alone until there is a persona', () => {
  assert.deepEqual(botIdentity({ name: 'notes', displayName: 'Fox', icon: 'owl' }), { name: 'Fox', icon: 'owl' });
  assert.deepEqual(botIdentity({ name: 'notes', displayName: null, icon: 'owl' }), { name: 'notes', icon: 'owl' });
  const ok = [['name', 'Fox Moth'], ['avatar', ':owl:'], ['avatar', 'owl'], ['personality', 'Dry.\nBrief.'], ['greeting', 'Hi'], ['instructions', 'Do it'], ['name', ''], ['greeting', '  ']];
  for (const [f, v] of ok) assert.equal(personaProblem(f, v), null, `${f}: ${v}`);
  const bad = [['name', 'x'.repeat(41), 'too_long'], ['name', 'a\nb', 'bad_value'], ['greeting', 'a\u0007b', 'bad_value'], ['greeting', 'x'.repeat(301), 'too_long'], ['personality', 'x'.repeat(1001), 'too_long'],
    ['instructions', 'x'.repeat(4001), 'too_long'], ['instructions', ' ', 'bad_value'], ['avatar', 'No Emoji!', 'bad_avatar'], ['colour', 'red', 'unknown_field'], ['name', 5, 'bad_value']];
  for (const [f, v, why] of bad) assert.equal(personaProblem(f, v), why, `${f}: ${String(v).slice(0, 8)}`);
  assert.deepEqual([personaValue('avatar', ' :owl: '), personaValue('name', '  '), personaValue('greeting', ' Hi ')], ['owl', null, 'Hi']);
  assert.equal(renderAgents({ name: 'a', job: ' do it ' }), '# a\n\ndo it\n');
  assert.equal(renderAgents({ name: 'a', displayName: 'Fox', job: 'do it' }), '# Fox\n\ndo it\n');
  assert.match(renderAgents({ name: 'a', personality: 'Dry.', job: 'do it' }), /^# a\n\n## Personality\n\nDry\.\n\n## Instructions\n\ndo it\n$/);
});
