// The launcher's own look at its programs, and what it says of it. The same on real users is in the image check (archil-image.yml).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { USERS } from '../isolate.js';
import { loginsDigest, notApart, passHeaders, runsAs, vaultNames } from '../isolation-pass.js';
import { checkTaken, readTaken } from '../own-backup.js';
import { start } from '../start.js';

const four = (id) => Array(4).fill(id).join('\t');
const status = (user, { parent = 7, groups = '', uid = four(user.uid), gid = four(user.gid), caps = {} } = {}) => `Name:\tnode\nPid:\t1\nPPid:\t${parent}\nUid:\t${uid}\nGid:\t${gid}\nGroups:\t${groups} \n`
  + ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].map((name) => `${name}:\t${caps[name] ?? (name === 'CapBnd' ? '00000000a80425fb' : '0000000000000000')}\n`).join('');
const pids = { gateway: 11, web: 12, worker: 13 };
const all = { 7: status(USERS.supervisor, { parent: 1 }), 11: status(USERS.gateway), 12: status(USERS.web), 13: status(USERS.worker) };
const none = { gateway: [], web: ['ARCHIE_VAULT_KEY'], worker: ['ARCHIE_VAULT_KEY'] };
const look = (seen = {}, given = none, more = {}) => notApart({ pids, given, self: 7, read: (pid) => { const text = { ...all, ...seen }[pid]; if (text === undefined) throw new Error('ENOENT'); return text; }, ...more });

test('three programs, each its own user under this launcher, are apart; anything else is named', () => {
  assert.equal(look(), undefined);
  assert.equal(look({ 11: status(USERS.web) }), 'gateway', 'another program\'s user');
  assert.equal(look({ 12: status(USERS.web, { uid: `${USERS.web.uid}\t${USERS.web.uid}\t0\t${USERS.web.uid}` }) }), 'web', 'a way back to root');
  assert.equal(look({ 13: status(USERS.worker, { groups: '10001' }) }), 'worker', 'an extra group');
  assert.equal(look({ 13: status(USERS.worker, { gid: four(0) }) }), 'worker');
  for (const name of ['CapInh', 'CapPrm', 'CapEff', 'CapAmb']) assert.equal(look({ 11: status(USERS.gateway, { caps: { [name]: '0000000000000001' } }) }), 'gateway', name);
  assert.equal(look({ 11: status(USERS.gateway, { parent: 1 }) }), 'gateway', 'not this launcher\'s child');
  assert.equal(look({ 7: status(USERS.node, { parent: 1 }) }), 'launcher');
  assert.equal(look({ 12: undefined }), 'web', 'gone');
  assert.equal(look({ 11: 'Name:\tnode\n' }), 'gateway', 'a system that does not say');
  assert.equal(look({}, none, { pids: { gateway: 11, web: 12 } }), 'worker');
});

test('the vaults\' keys and places are web\'s and the worker\'s only, and the Discord key goes to both or neither', () => {
  assert.deepEqual(vaultNames({ ARCHIE_DISCORD_KEY: '', ARCHIE_VAULT_FILE: 'f', ARCHIE_GATEWAY_KEY: 'g' }), ['ARCHIE_DISCORD_KEY', 'ARCHIE_VAULT_FILE'], 'a name with no value counts');
  const key = ['ARCHIE_DISCORD_KEY'];
  assert.equal(look({}, { gateway: [], web: key, worker: key }), undefined);
  for (const name of ['ARCHIE_DISCORD_KEY', 'ARCHIE_DISCORD_FILE', 'ARCHIE_VAULT_KEY', 'ARCHIE_VAULT_FILE']) assert.equal(look({}, { ...none, gateway: [name] }), 'keys', name);
  assert.equal(look({}, { gateway: [], web: key, worker: [] }), 'keys');
});

test('runsAs reads the system\'s real answer', { skip: process.platform !== 'linux' }, async () => {
  const text = (await readFile('/proc/self/status', 'utf8')).replace(/^Groups:.*$/m, 'Groups:\t');
  const me = { uid: process.getuid(), gid: process.getgid() };
  assert.equal(runsAs(text, me, process.ppid), me.uid !== 0);
  assert.equal(runsAs(text, { ...me, uid: me.uid + 1 }, process.ppid), false);
  assert.equal(runsAs(text, me, process.ppid + 1), false);
});

const logins = Object.fromEntries(Object.keys(pids).map((name) => [name, `postgresql://archie_${name}_0123456789abcdef:pw-${name}@db.example/x`]));
/** A launcher with stand-in programs that say nothing on their own. */
function launcher({ env = {}, apart = () => undefined, dropTo = async () => {} } = {}) {
  const kids = {};
  const lines = [];
  const launch = (file, [name], { env: given }) => {
    kids[name] = Object.assign(new EventEmitter(), { connected: true, pid: pids[name], given, sent: [], send(m) { this.sent.push(m); if (m === 'stop') this.disconnect(); },
      disconnect() { if (this.connected) { this.connected = false; this.emit('exit', 0, null); } } });
    return kids[name];
  };
  const service = start({ env: { ARCHIE_SEPARATE_USERS: 'on', PORT: '0', ...env }, logins: { ...logins }, getuid: () => 0, launch, dropTo, apart, firstHealthMs: 60_000, log: (line) => lines.push(line) });
  const say = (...names) => { for (const name of names) kids[name].emit('message', { dropped: kids[name].given.ARCHIE_STARTUP_ID }); };
  return { service, kids, lines, say, told: () => Object.values(kids).filter((k) => k.sent.some((m) => m?.isolated)).length };
}
const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });

test('no program loads its code before all three gave up root, the launcher did too, and its look found them apart', async () => {
  let free;
  const l = launcher({ dropTo: () => new Promise((resolve) => { free = resolve; }) });
  const ids = new Set(Object.values(l.kids).map((k) => k.given.ARCHIE_STARTUP_ID));
  assert.equal(ids.size, 1);
  const [id] = ids;
  assert.match(id, /^[a-f0-9]{32}$/);
  l.say('gateway', 'web');
  l.kids.worker.emit('message', { dropped: 'f'.repeat(32) }); // another start's name
  free(); await settle();
  assert.deepEqual([l.told(), l.service.isolation()], [0, undefined]);
  l.say('worker');
  assert.equal(l.told(), 3);
  assert.ok(Object.values(l.kids).every((k) => k.sent[0].isolated === id));
  assert.deepEqual(l.service.isolation(), { startup: id, logins: loginsDigest(id, Object.fromEntries(Object.keys(pids).map((n) => [n, `archie_${n}_0123456789abcdef`]))), discordKey: false });
  l.service.stop(); await l.service.done;
  assert.equal(l.service.isolation(), undefined, 'a stopped start has no pass');

  const early = launcher({ dropTo: () => new Promise(() => {}) });
  early.say('gateway', 'web', 'worker'); await settle();
  assert.equal(early.told(), 0, 'the launcher is still root');
  early.service.stop(); await early.service.done;
});

test('programs that are not apart are never let on: everything stops, and it says which', async () => {
  const l = launcher({ apart: () => 'gateway' });
  await settle(); l.say('gateway', 'web', 'worker');
  assert.equal(await l.service.done, 1);
  assert.equal(l.told(), 0);
  assert.ok(l.lines.some((line) => line.includes('not kept apart (gateway)')));
});

test('the pass is looked at anew each time, and every start has a name of its own whatever it was given', async () => {
  let wrong;
  const env = { ARCHIE_STARTUP_ID: 'a'.repeat(32), ARCHIE_ISOLATED: 'proven', ARCHIE_DISCORD_KEY: 'k', ARCHIE_DISCORD_FILE: 'f', ARCHIE_OWN_APPS: 'on' };
  const [one, two] = [launcher({ env, apart: ({ given }) => { assert.deepEqual(given.gateway, []); return wrong; } }), launcher({ env })];
  await settle();
  for (const l of [one, two]) l.say('gateway', 'web', 'worker');
  const [a, b] = [one.service.isolation(), two.service.isolation()];
  assert.equal(a.discordKey, true);
  assert.equal(new Set([a.startup, b.startup, env.ARCHIE_STARTUP_ID]).size, 3);
  assert.notEqual(a.logins, b.logins, 'the same logins, another start');
  assert.ok(Object.values(one.kids).every((k) => k.given.ARCHIE_ISOLATED === undefined), 'only drop.js says so');
  wrong = 'web';
  assert.equal(one.service.isolation(), undefined);
  for (const l of [one, two]) { l.service.stop(); await l.service.done; }
});

test('without separate users there is no startup name, no wait and no pass', async () => {
  const seen = [];
  const s = start({ env: { PORT: '0', ARCHIE_STARTUP_ID: 'a'.repeat(32) }, launch: (file, args, o) => { seen.push(o.env.ARCHIE_STARTUP_ID); return Object.assign(new EventEmitter(), { connected: true, kill() { this.emit('exit', null, 'SIGTERM'); } }); }, stopMs: 20, firstHealthMs: 60_000, log: () => {} });
  assert.deepEqual([seen, s.isolation()], [[undefined, undefined, undefined], undefined]);
  s.stop(); await s.done;
});

test('the health answer repeats only a well-formed question and says nothing without a pass', () => {
  const pass = { startup: 'b'.repeat(32), logins: 'c'.repeat(64), discordKey: true };
  assert.deepEqual(passHeaders(undefined, { nonce: 'd'.repeat(32) }), {});
  const said = passHeaders(pass, { settings: 'e'.repeat(64), nonce: 'd'.repeat(32) });
  assert.deepEqual([said['x-archie-nonce'], said['x-archie-discord-key'], said['x-archie-settings'], said['cache-control']], ['d'.repeat(32), 'web-worker', 'e'.repeat(64), 'no-store']);
  for (const nonce of [undefined, 'x', 'D'.repeat(32), `${'d'.repeat(32)}\n`, ['d']]) assert.equal('x-archie-nonce' in passHeaders(pass, { nonce }), false);
});

test('the start\'s word on its own backup needs the pass and a well-formed question, and is read back as it was said', () => {
  const pass = { startup: 'b'.repeat(32), logins: 'c'.repeat(64), discordKey: 'absent' };
  const nonce = 'd'.repeat(32);
  const taken = { createdAt: '2026-12-23T06:54:31.061Z', dump: 'e'.repeat(64), vault: 'f'.repeat(64) };
  for (const backup of [taken, { ...taken, vault: null }, null]) assert.deepEqual(readTaken(passHeaders(pass, { nonce, backup })['x-archie-backup']), backup);
  for (const said of [passHeaders(undefined, { nonce, backup: taken }), passHeaders(pass, { backup: taken }), passHeaders(pass, { nonce })]) assert.equal('x-archie-backup' in said, false);
  for (const wrong of [undefined, {}, 'x', { ...taken, vault: undefined }, { ...taken, dump: 'E'.repeat(64) }, { ...taken, createdAt: 'now' }]) assert.equal(checkTaken(wrong), undefined);
  for (const said of [null, '', 'x', `${taken.createdAt} ${taken.dump}`, `${taken.createdAt} ${taken.dump} none more`]) assert.equal(readTaken(said), undefined);
});

test('a program under drop.js counts as isolated only after its launcher said so for this start', async () => {
  const source = await readFile(new URL('../drop.js', import.meta.url), 'utf8');
  const at = (text) => { assert.equal(source.split(text).length, 2, text); return source.indexOf(text); };
  const order = ['await drop(USERS[name])', 'delete process.env.ARCHIE_ISOLATED', 'process.send({ dropped: startup })', 'await seen', "process.env.ARCHIE_ISOLATED = 'proven'", 'await import('].map(at);
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
});
