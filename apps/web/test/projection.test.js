import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tokenName } from '@archie/discord';
import { ownTokenName } from '@archie/slack';
import { FILE, ProjectionUnavailable, createPublisher, openProjection } from '../src/projection.js';

const key = () => randomBytes(32).toString('base64');
const row = (n, version = 1) => ({ user_id: `u${n}`, bot_id: `b${n}`, app_id: `a${n}`, version });
const nameOf = (r) => tokenName({ userId: r.user_id, botId: r.bot_id, appId: r.app_id, gen: r.version });
async function setup(t, rows, tokens) {
  const dir = await mkdtemp(join(tmpdir(), 'projection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const k = key();
  const state = { rows, tokens, clock: 1_000_000, reads: 0 };
  state.acks = [];
  const db = { query: async (sql, params) => {
    if (/bot_discord_apps/.test(sql)) return { rows: state.rows };
    if (/AS at$/.test(sql.trim())) return { rows: [{ at: new Date(state.clock) }] };
    if (/confirmed_at/.test(sql) && state.failConfirm) throw new Error('the database went away');
    if (/SELECT runtime, host, dir/.test(sql)) return { rows: state.others ?? [] };
    state.acks.push({ sql, params });
    if (/SET holds = ARRAY/.test(sql)) state.fileAtWriteAhead = existsSync(join(dir, FILE)) ? 'there' : 'not yet';
    return { rows: [], rowCount: state.noRow && /SET holds = ARRAY/.test(sql) ? 0 : 1 };
  } };
  const vault = { get: async (name) => { state.reads += 1; if (state.fail) throw new Error('vault unreadable'); return state.tokens[name] ?? null; } };
  const publisher = createPublisher({ dir, key: k, db, vault, now: () => state.clock });
  const reader = openProjection({ dir, key: k, now: () => state.clock });
  return { dir, k, state, publisher, reader };
}

test('the gateway gets the token of an installed app, and nothing of the others', async (t) => {
  const a = row(1); const b = row(2);
  const s = await setup(t, [a], { [nameOf(a)]: 'token-a', [nameOf(b)]: 'token-b', 'connector/x': 'secret' });
  await s.publisher.publish();
  assert.equal(await s.reader.get(nameOf(a)), 'token-a');
  await assert.rejects(s.reader.get(nameOf(b)), ProjectionUnavailable, 'an app that is not in the copy is "wait", not "gone"');
  await assert.rejects(s.reader.get('connector/x'), ProjectionUnavailable);
  const text = await readFile(join(s.dir, FILE), 'utf8');
  assert.ok(!text.includes('token-a') && !text.includes('token-b'), 'sealed on the disk');
  assert.deepEqual((await readdir(s.dir)).sort(), [FILE], 'no staged copy is left behind');
  assert.equal((await stat(join(s.dir, FILE))).mode & 0o777, 0o644);
});

test('a token the vault does not have is said to be missing, but a vault that cannot be read says nothing', async (t) => {
  const a = row(1);
  const s = await setup(t, [a], {});
  await s.publisher.publish();
  assert.equal(await s.reader.get(nameOf(a)), null, 'fresh copy, no token: the app is broken');
  const b = row(2);
  s.state.rows = [a, b]; s.state.fail = true;
  await s.publisher.publish();
  await assert.rejects(s.reader.get(nameOf(b)), ProjectionUnavailable, 'nothing new was written: wait');
  s.state.fail = false;
  s.state.tokens[nameOf(b)] = 'token-b';
  await s.publisher.publish();
  assert.equal(await s.reader.get(nameOf(b)), 'token-b');
});

test('a new generation, a removed app and a deleted account change the copy; an unchanged one is only rewritten now and then', async (t) => {
  const a = row(1); const a2 = row(1, 2);
  const s = await setup(t, [a], { [nameOf(a)]: 'old', [nameOf(a2)]: 'new' });
  assert.equal(await s.publisher.publish(), true);
  s.state.reads = 0;
  assert.equal(await s.publisher.publish(), false, 'nothing changed');
  assert.equal(s.state.reads, 0, 'and the vault was not read');
  s.state.rows = [a2];
  assert.equal(await s.publisher.publish(), true);
  assert.equal(await s.reader.get(nameOf(a2)), 'new');
  await assert.rejects(s.reader.get(nameOf(a)), ProjectionUnavailable, 'the old generation is not in it');
  s.state.rows = [];
  await s.publisher.publish();
  await assert.rejects(s.reader.get(nameOf(a2)), ProjectionUnavailable, 'removed: not there');
  s.state.clock += 31_000;
  assert.equal(await s.publisher.publish(), true, 'rewritten after the beat');
});

test('a copy that is too old, cut, not ours or from another run is refused', async (t) => {
  const a = row(1);
  const s = await setup(t, [a], { [nameOf(a)]: 'token-a' });
  await s.publisher.publish();
  s.state.clock += 91_000;
  await assert.rejects(s.reader.get(nameOf(a)), /out of date/, 'web is not alive: the gateway waits');
  s.state.clock -= 91_000;
  assert.equal(await s.reader.get(nameOf(a)), 'token-a');
  const other = openProjection({ dir: s.dir, key: key(), now: () => s.state.clock });
  await assert.rejects(other.get(nameOf(a)), ProjectionUnavailable, 'another key');
  const text = await readFile(join(s.dir, FILE), 'utf8');
  await writeFile(join(s.dir, FILE), text.slice(0, -6));
  await assert.rejects(s.reader.get(nameOf(a)), ProjectionUnavailable, 'cut');
  await rm(join(s.dir, FILE));
  await assert.rejects(s.reader.get(nameOf(a)), /not published yet/);
});

test('apps that change while the tokens are being read are looked at again before anything is written, so a removed owner\'s token never goes out', async (t) => {
  const a = row(1); const b = row(2);
  const s = await setup(t, [a, b], { [nameOf(a)]: 'token-a', [nameOf(b)]: 'token-b' });
  // b's owner is deleted just after the vault gave out b's token (the look at the apps was taken before).
  const get = s.state.tokens;
  let first = true;
  s.state.rows = [a, b];
  const real = s.publisher;
  const origRows = s.state.rows;
  Object.defineProperty(s.state, 'tokens', { get() { if (first) { first = false; queueMicrotask(() => { s.state.rows = [a]; }); } return get; } });
  void origRows;
  await real.publish();
  assert.equal(await s.reader.get(nameOf(a)), 'token-a');
  await assert.rejects(s.reader.get(nameOf(b)), ProjectionUnavailable, 'not in what was written');
  const text = await readFile(join(s.dir, FILE), 'utf8');
  assert.ok(!text.includes('token-b'));
});

test('one name the vault cannot read leaves out only that name; the rest are published', async (t) => {
  const a = row(1); const b = row(2);
  const s = await setup(t, [a, b], { [nameOf(a)]: 'token-a', [nameOf(b)]: 'token-b' });
  const real = s.state.tokens;
  s.state.tokens = new Proxy(real, { get: (o, k) => { if (k === nameOf(b)) throw new Error('unreadable'); return o[k]; } });
  await s.publisher.publish();
  assert.equal(await s.reader.get(nameOf(a)), 'token-a', 'the other owner is not held up');
  await assert.rejects(s.reader.get(nameOf(b)), ProjectionUnavailable, 'the one that failed waits');
});

test('what may be in the file is recorded before the file is written, and cleared only by a confirmed write; a write whose confirmation fails clears nothing', async (t) => {
  const a = row(1); const b = row(2);
  const s = await setup(t, [a, b], { [nameOf(a)]: 'token-a', [nameOf(b)]: 'token-b' });
  await s.publisher.publish();
  assert.equal(s.state.fileAtWriteAhead, 'not yet', 'both owners were recorded as held before any file existed');
  const wrote = s.state.acks.filter((x) => /SET holds = ARRAY/.test(x.sql));
  assert.deepEqual(wrote.at(-1).params[1].sort(), ['u1', 'u2']);
  const confirmed = s.state.acks.filter((x) => /confirmed_at/.test(x.sql));
  assert.deepEqual(confirmed.at(-1).params[1].sort(), ['u1', 'u2']);
  // The second owner is removed and the file is renamed, but the confirmation does not get through: the file is there, nothing was cleared.
  s.state.rows = [a]; s.state.failConfirm = true;
  const before = s.state.acks.length;
  assert.equal(await s.publisher.publish(), false);
  assert.ok(!s.state.acks.slice(before).some((x) => /confirmed_at/.test(x.sql)), 'no clearing statement ran');
  assert.equal(await s.reader.get(nameOf(a)), 'token-a', 'the new file is in place');
  // The next look writes again and confirms with only the first owner.
  s.state.failConfirm = false;
  assert.equal(await s.publisher.publish(), true, 'tried again at once, not after the beat');
  assert.deepEqual(s.state.acks.filter((x) => /confirmed_at/.test(x.sql)).at(-1).params[1], ['u1']);
});

test('a start never drops another run\'s record, whatever its folder or machine looks like; a stop removes the file before its own record', async (t) => {
  const a = row(1);
  const s = await setup(t, [a], { [nameOf(a)]: 'token-a' });
  const me = hostname();
  s.state.others = [
    { runtime: 'same-host-folder-gone', host: me, dir: join(tmpdir(), 'not-here-2') },
    { runtime: 'elsewhere', host: 'another-machine', dir: join(tmpdir(), 'not-here-1') },
  ];
  await s.publisher.publish();
  assert.deepEqual(s.state.acks.filter((x) => /DELETE FROM gateway_copy_ack/.test(x.sql)), [], 'no record was dropped');
  assert.ok(!s.state.acks.some((x) => /SELECT runtime, host, dir/.test(x.sql)), 'and other runs are not even looked at');
  await s.publisher.stop();
  await assert.rejects(readFile(join(s.dir, FILE)), /ENOENT/, 'the file is gone');
  const last = s.state.acks.at(-1);
  assert.match(last.sql, /DELETE FROM gateway_copy_ack WHERE runtime = \$1/);
  assert.ok(!['same-host-folder-gone', 'elsewhere'].includes(last.params[0]), 'only its own');
});

test('a run whose record is gone does not make a new one quietly', async (t) => {
  const a = row(1);
  const s = await setup(t, [a], { [nameOf(a)]: 'token-a' });
  await s.publisher.publish();
  s.state.noRow = true; s.state.rows = [a, row(2)]; s.state.tokens[nameOf(row(2))] = 'b';
  assert.equal(await s.publisher.publish(), false, 'it did not write');
  await assert.rejects(readFile(join(s.dir, FILE)), /ENOENT/, 'and took its copy away');
  s.state.noRow = false;
  assert.equal(await s.publisher.publish(), false, 'and stays stopped');
});

test('the key must be 32 bytes', () => {
  assert.throws(() => openProjection({ dir: '/x', key: 'short' }), /32 bytes/);
  assert.throws(() => createPublisher({ dir: '/x', key: '', db: {}, vault: {} }), /32 bytes/);
});

test('the tokens of own Slack apps are in the same copy, under their own names', async (t) => {
  const discord = { ...row(1), surface: 'discord' };
  const slack = { ...row(1), surface: 'slack' };
  const ref = ownTokenName({ userId: 'u1', botId: 'b1', appId: 'a1', gen: 1 });
  const s = await setup(t, [discord], { [nameOf(discord)]: 'token-d', [ref]: 'token-s' });
  await s.publisher.publish();
  await assert.rejects(s.reader.get(ref), ProjectionUnavailable);
  s.state.rows = [discord, slack];
  await s.publisher.publish();
  assert.deepEqual([await s.reader.get(nameOf(discord)), await s.reader.get(ref)], ['token-d', 'token-s']);
});
