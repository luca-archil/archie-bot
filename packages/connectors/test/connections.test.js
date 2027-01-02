import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect, KEYLESS_TOOLS, migrateUp, MOST_TOOLS } from '@archie/db';
import { asService, openTestDb } from '../../db/test/helpers.js';
import { createConnections, EVERYDAY, MAX_TOOLS, offered, PRESETS, toolsHere } from '../src/index.js';
import { fakeTool } from './fake-tool.js';

const back = { redirectUri: 'https://archie.test/tools/back' };
const NOTES = { name: 'notes', url: 'https://mcp.notes.dev/mcp' };
const KEYED = { name: 'keyed', url: 'https://keyed.docs.dev/mcp', key: 'key-of-sam' };

async function setup(t, o = {}) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const w = { db, sealed: new Map(), applied: [], time: Date.now(), tool: fakeTool(o) };
  w.vault = { get: async (k) => w.sealed.get(k) ?? null, set: async (k, v, { allowed }) => { if (!await allowed()) return false; w.sealed.set(k, v); return true; }, delete: async (k) => { w.sealed.delete(k); } };
  w.c = createConnections({ db, vault: w.vault, open: async () => !w.closed, fetch: w.tool.fetch, now: () => w.time, apply: async (u) => { w.applied.push(u); } });
  const person = async (name) => {
    const { rows: [u] } = await db.query('INSERT INTO users (display_name) VALUES ($1) RETURNING id', [name]);
    const bots = {};
    for (const b of ['scout', 'writer']) bots[b] = (await db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [u.id, b])).rows[0].id;
    return { id: u.id, bots };
  };
  w.sam = await person('Sam');
  w.kim = await person('Kim');
  w.signIn = async (who = w.sam, tool = NOTES) => w.c.finish(who.id, w.tool.signIn((await w.c.add(who.id, tool, back)).signIn));
  return w;
}
const refused = (code) => (e) => e.code === code;

test('a key tool and a sign-in tool work for the bot they are on for, and not for another', async (t) => {
  const w = await setup(t);
  assert.deepEqual(await w.c.add(w.sam.id, KEYED, back), { name: 'keyed', auth: 'key' });
  await w.signIn();
  assert.deepEqual((await w.c.forSandbox(w.sam.id)).rules, [], 'on for no bot: its key goes nowhere');
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  await w.c.allow(w.sam.id, 'notes', 'writer', true);
  const got = await w.c.forSandbox(w.sam.id);
  assert.deepEqual(got, {
    any: true,
    rules: [{ host: 'keyed.docs.dev', headers: { authorization: 'Bearer key-of-sam' } }, { host: 'mcp.notes.dev', headers: { authorization: 'Bearer access-1' } }],
    bots: { [w.sam.bots.scout]: [{ name: 'keyed', url: KEYED.url }], [w.sam.bots.writer]: [{ name: 'notes', url: NOTES.url }] },
    failed: {}, idle: [{ name: 'keyed', bots: [w.sam.bots.scout], why: null }, { name: 'notes', bots: [w.sam.bots.writer], why: null }], may: true, gone: [], taken: [],
  });
  const marks = Object.fromEntries((await w.db.query("SELECT name, id::text || '.' || conn_gen AS mark FROM connections")).rows.map((r) => [r.name, r.mark]));
  assert.deepEqual(await w.c.list(w.sam.id), [
    { name: 'keyed', url: KEYED.url, auth: 'key', bots: ['scout'], mark: marks.keyed, state: 'ready' }, { name: 'notes', url: NOTES.url, auth: 'sign_in', bots: ['writer'], mark: marks.notes, state: 'ready' }]);
  // Nothing of it in the database.
  const all = JSON.stringify((await w.db.query('SELECT * FROM connections')).rows);
  assert.ok(!/key-of-sam|access-|refresh-/.test(all));
  // Nor for anyone else.
  assert.deepEqual(await w.c.list(w.kim.id), []);
  await assert.rejects(w.c.allow(w.kim.id, 'keyed', 'scout', true), refused('not_found'));
  await assert.rejects(w.c.remove(w.kim.id, 'keyed'), refused('not_found'));
  await w.db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.sam.bots.scout]);
  assert.deepEqual((await w.c.forSandbox(w.sam.id)).rules.map((r) => r.host), ['mcp.notes.dev'], 'a deleted bot needs nothing');
});

test('connected for one bot: on for it in the same step, by its id, and never for somebody else\'s or one that is gone', async (t) => {
  const w = await setup(t);
  const { scout, writer } = w.sam.bots;
  const on = async () => (await w.c.list(w.sam.id)).map((r) => [r.name, r.state, ...r.bots]);
  const had = async () => (await w.db.query('SELECT name FROM bots WHERE had_tools')).rows.map((r) => r.name);
  for (const bot of [w.kim.bots.scout, 'scout', '', {}]) await assert.rejects(w.c.add(w.sam.id, { ...KEYED, bot }, back), refused('no_such_bot'));
  assert.deepEqual([await on(), w.sealed.size, w.tool.calls.length], [[], 0, 0], 'refused before anything is done');
  await w.c.add(w.sam.id, { ...KEYED, bot: scout }, back);
  assert.deepEqual([await on(), await had()], [[['keyed', 'ready', 'scout']], ['scout']]);
  const start = async (bot) => w.tool.signIn((await w.c.add(w.sam.id, { ...NOTES, bot }, back)).signIn);
  const begun = await start(writer);
  assert.deepEqual(await on(), [['keyed', 'ready', 'scout']], 'nothing before they are back');
  await w.c.finish(w.sam.id, begun);
  assert.deepEqual(await on(), [['keyed', 'ready', 'scout'], ['notes', 'ready', 'writer']]);
  // The bot was deleted while they were away, and another has its name: the tool is connected, for neither.
  await w.c.allow(w.sam.id, 'notes', 'writer', false);
  const late = await start(writer);
  await w.db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [writer]);
  await w.db.query("INSERT INTO bots (user_id, name) VALUES ($1, 'writer')", [w.sam.id]);
  await w.c.finish(w.sam.id, late);
  assert.deepEqual((await on()).at(-1), ['notes', 'ready']);
});

test('a yes on the page is for that very connection and bot: signed in again, or another by the same name, needs a new one', async (t) => {
  const w = await setup(t);
  const { scout, writer } = w.sam.bots;
  const seen = async () => (await w.c.list(w.sam.id))[0];
  const yes = (mark, botId = scout) => w.c.allow(w.sam.id, 'keyed', 'scout', true, { mark, botId });
  await w.c.add(w.sam.id, KEYED, back);
  const first = await seen();
  await w.c.add(w.sam.id, { ...KEYED, key: 'another-key-of-sam' }, back);
  const second = await seen();
  assert.deepEqual({ ...second, mark: null }, { ...first, mark: null }, 'it looks the same');
  await assert.rejects(yes(first.mark), refused('changed'));
  await w.c.remove(w.sam.id, 'keyed');
  await w.db.query('DELETE FROM connections');
  await w.c.add(w.sam.id, KEYED, back);
  await assert.rejects(yes(second.mark), refused('changed'));
  const { mark } = await seen();
  await assert.rejects(yes(mark, writer), refused('changed'), 'the bot of that name is another one');
  assert.deepEqual((await seen()).bots, []);
  await yes(mark);
  assert.deepEqual((await seen()).bots, ['scout']);
});

test('connected as a new one, it never changes the key or sign-in that other bots use, also when that one came while they were away to sign in', async (t) => {
  const w = await setup(t);
  const { scout, writer } = w.sam.bots;
  const keys = () => [...w.sealed.values()].map((v) => JSON.parse(v).access);
  const begun = w.tool.signIn((await w.c.add(w.sam.id, { ...NOTES, bot: scout, onlyNew: true }, back)).signIn);
  await w.c.add(w.sam.id, { ...KEYED, bot: writer, onlyNew: true }, back);
  await assert.rejects(w.c.add(w.sam.id, { ...KEYED, key: 'another-key-of-sam', bot: scout, onlyNew: true }, back), refused('name_taken'));
  assert.deepEqual(keys(), ['key-of-sam']);
  await w.c.add(w.sam.id, { ...NOTES, key: 'notes-key-of-sam', bot: writer }, back);
  await assert.rejects(w.c.finish(w.sam.id, begun), refused('changed'));
  assert.deepEqual((await w.c.list(w.sam.id)).map((r) => [r.name, r.auth, ...r.bots]), [['keyed', 'key', 'writer'], ['notes', 'key', 'writer']]);
  assert.deepEqual(keys().sort(), ['key-of-sam', 'notes-key-of-sam']);
});

test('two that connect the same new tool at once: one is saved, and the other changes nothing', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections' }, async (t) => {
  const w = await setup(t);
  const { scout, writer } = w.sam.bots;
  const r = await Promise.allSettled([w.c.add(w.sam.id, { ...KEYED, bot: scout, onlyNew: true }, back), w.c.add(w.sam.id, { ...KEYED, key: 'another-key-of-sam', bot: writer, onlyNew: true }, back)]);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  const won = r[0].status === 'fulfilled' ? ['scout', 'key-of-sam'] : ['writer', 'another-key-of-sam'];
  assert.deepEqual([(await w.c.list(w.sam.id))[0].bots, [...w.sealed.values()].map((v) => JSON.parse(v).access)], [[won[0]], [won[1]]]);
});

test('picked in the chat: only that very tool, as it was then, before a key is asked for and again when it is saved', async (t) => {
  const w = await setup(t);
  const { scout } = w.sam.bots;
  const mark = async (name) => (await w.db.query("SELECT id::text || '.' || conn_gen AS mark FROM connections WHERE user_id = $1 AND name = $2", [w.sam.id, name])).rows[0].mark;
  const fail = (name) => w.db.query("UPDATE connections SET status = 'error' WHERE user_id = $1 AND name = $2", [w.sam.id, name]);
  const ask = (name, was, who = w.sam) => w.c.picked(who.id, { name, was, bot: scout });
  // One of the well-known ones: its own address, and only while there is none by that name.
  assert.deepEqual(await ask('github', ''), { name: 'github', url: 'https://api.githubcopilot.com/mcp/', key: true });
  assert.deepEqual(await ask('', ''), {});
  await assert.rejects(ask('github', '', w.kim), refused('no_such_bot'));
  await assert.rejects(ask('nothing', ''), refused('changed'));
  await assert.rejects(w.c.add(w.sam.id, { name: 'github', url: 'https://api.githubcopilot.com/other', key: 'key-of-sam', bot: scout, was: '' }, back), refused('changed'));
  await w.c.add(w.sam.id, { name: 'github', url: 'https://other.docs.dev/mcp', key: 'key-of-sam' }, back);
  await assert.rejects(ask('github', ''), refused('changed'));
  // One that needs them again: that connection, not since it was given another key.
  await w.signIn();
  await assert.rejects(ask('notes', await mark('notes')), refused('changed'), 'it works');
  await fail('notes');
  const was = await mark('notes');
  assert.deepEqual(await ask('notes', was), { name: 'notes', url: NOTES.url, key: false, again: true });
  const start = async (m) => w.tool.signIn((await w.c.add(w.sam.id, { ...NOTES, bot: scout, was: m }, back)).signIn);
  const late = await start(was);
  await w.c.add(w.sam.id, { ...NOTES, key: 'a-newer-key' }, back);
  const newer = await mark('notes');
  await assert.rejects(w.c.finish(w.sam.id, late), refused('changed'));
  assert.deepEqual([await mark('notes'), (await w.c.list(w.sam.id)).find((r) => r.name === 'notes')], [newer, { name: 'notes', url: NOTES.url, auth: 'key', bots: [], mark: newer, state: 'ready' }], 'the newer key stays, and the bot gets nothing');
  await assert.rejects(ask('notes', was), refused('changed'));
  // Disconnected while they were away: it doesn't come back.
  await fail('notes');
  const gone = await start(await mark('notes'));
  await w.db.query("DELETE FROM connections WHERE user_id = $1 AND name = 'notes'", [w.sam.id]);
  await assert.rejects(w.c.finish(w.sam.id, gone), refused('changed'));
  // Another one in its place, with that name at that site, which needs them too: another address there may be somebody else's.
  await w.signIn();
  await fail('notes');
  const old = await mark('notes');
  await w.db.query("DELETE FROM connections WHERE user_id = $1 AND name = 'notes'", [w.sam.id]);
  const there = NOTES.url.replace(/[^/]*$/, 'another');
  await w.c.add(w.sam.id, { name: 'notes', url: there, key: 'key-of-sam' }, back);
  await fail('notes');
  await assert.rejects(ask('notes', old), refused('changed'));
  for (const url of [there, NOTES.url]) await assert.rejects(w.c.add(w.sam.id, { name: 'notes', url, key: 'a-newer-key', bot: scout, was: old }, back), refused('changed'));
  await w.db.query("DELETE FROM connections WHERE user_id = $1 AND name = 'notes'", [w.sam.id]);
  // And nothing in the way: connected, and on.
  await w.signIn();
  await fail('notes');
  await w.c.finish(w.sam.id, await start(await mark('notes')));
  assert.deepEqual((await w.c.list(w.sam.id)).find((r) => r.name === 'notes').bots, ['scout']);
});

test("an address that became one of ours since it was connected doesn't get the key", async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  const later = createConnections({ db: w.db, vault: w.vault, open: async () => true, reserved: ['docs.dev'] });
  await assert.rejects(later.forSandbox(w.sam.id), refused('reserved_address'));
});

test('a tool that needs no key', async (t) => {
  const w = await setup(t);
  assert.deepEqual(await w.c.add(w.sam.id, { name: 'docs', url: 'https://open.docs.dev/mcp' }, back), { name: 'docs', auth: 'none' });
  await w.c.allow(w.sam.id, 'docs', 'scout', true);
  assert.deepEqual((await w.c.forSandbox(w.sam.id)).rules, [{ host: 'open.docs.dev', headers: null }]);
  assert.equal(w.sealed.size, 0);
  await assert.rejects(w.c.add(w.sam.id, { ...KEYED, key: '' }, back), refused('needs_key'));
});

test('that a bot ever had a tool stays known after it is off again or gone, for that bot only', async (t) => {
  const w = await setup(t);
  const had = async () => (await w.db.query('SELECT name FROM bots WHERE had_tools ORDER BY name')).rows.map((r) => r.name);
  await w.c.add(w.sam.id, KEYED, back);
  assert.deepEqual(await had(), []);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  await w.c.allow(w.sam.id, 'keyed', 'scout', false);
  await w.c.remove(w.sam.id, 'keyed');
  assert.deepEqual(await had(), ['scout']);
});

test('a sign-in is for the person who started it, once, within ten minutes', async (t) => {
  const w = await setup(t);
  const start = async () => w.tool.signIn((await w.c.add(w.sam.id, NOTES, back)).signIn);
  let a = await start();
  await assert.rejects(w.c.finish(w.kim.id, a), refused('sign_in_expired'));
  await assert.rejects(w.c.finish(w.sam.id, { state: a.state }), refused('sign_in_expired'));
  await w.c.finish(w.sam.id, a);
  await assert.rejects(w.c.finish(w.sam.id, a), refused('sign_in_expired'));
  a = await start();
  w.time += 10 * 60_000 + 1;
  await assert.rejects(w.c.finish(w.sam.id, a), refused('sign_in_expired'));
});

test('a code from another sign-in service is never sent on', async (t) => {
  const issuer = 'https://login.notes.dev';
  for (const [answer, ok] of [[{ iss: issuer }, true], [{ iss: undefined }, false], [{ iss: null }, false], [{ iss: '' }, false], [{ iss: `${issuer}/` }, false],
    [{ iss: 'https://login.other.dev' }, false], [{ redirectUri: `${back.redirectUri}/${'a'.repeat(22)}` }, false], [{ redirectUri: undefined }, false]]) {
    const w = await setup(t);
    const a = { ...w.tool.signIn((await w.c.add(w.sam.id, NOTES, back)).signIn), ...answer };
    if (ok) { await w.c.finish(w.sam.id, a); continue; }
    await assert.rejects(w.c.finish(w.sam.id, a), refused('sign_in_expired'));
    assert.ok(!w.tool.calls.some((c) => /token/.test(c.url)));
  }
  const way = async (as) => { const w = await setup(t, { as }); return w.tool.signIn((await w.c.add(w.sam.id, NOTES, back)).signIn).redirectUri; };
  assert.notEqual(await way('login.notes.dev'), await way('login.other.dev'));
});

test('a sign-in service that never says who it is is refused before anyone is sent there', async (t) => {
  for (const says of [undefined, false, 'true']) {
    const w = await setup(t, { service: { authorization_response_iss_parameter_supported: says } });
    await assert.rejects(w.c.add(w.sam.id, NOTES, back), refused('no_issuer'));
    assert.ok(!w.tool.calls.some((c) => /register|token/.test(c.url)));
  }
});

test('a key or token of 8 characters is the shortest one taken', async (t) => {
  const w = await setup(t);
  await assert.rejects(w.c.add(w.sam.id, { ...KEYED, key: 'abcdefg' }, back), refused('bad_key'));
  await w.c.add(w.sam.id, { ...KEYED, key: 'abcdefgh' }, back);
  w.tool.access = 'tokens7';
  await assert.rejects(w.signIn(), refused('no_answer'));
  w.tool.access = 'tokens-8';
  await w.signIn();
  await w.c.allow(w.sam.id, 'notes', 'scout', true);
  const token = async () => (await w.c.forSandbox(w.sam.id)).rules.find((r) => r.host === 'mcp.notes.dev')?.headers.authorization;
  w.time += 46 * 60_000;
  w.tool.access = 'renewed';
  const kept = w.tool.refreshToken;
  assert.equal(await token(), 'Bearer tokens-8', 'a renewed one that is too short is not kept');
  w.tool.access = 'renewed8';
  w.tool.refreshToken = kept; // the service gave out a new one with the refused answer
  assert.equal(await token(), 'Bearer renewed8');
});

test('a sign-in that points somewhere else is refused', async (t) => {
  for (const o of [{ as: '10.0.0.1' }, { about: { resource: 'https://mcp.other.dev/mcp' } }, ...['/other', '/mcp2', '/mcp/x', '/mcp?tenant=2'].map((p) => ({ about: { resource: `https://mcp.notes.dev${p}` } })), { as: 'localhost' },
    { service: { issuer: 'https://login.other.dev' } }, { service: { token_endpoint: 'https://10.0.0.1/token' } }, { service: { authorization_endpoint: 'http://login.notes.dev/authorize' } }]) {
    const w = await setup(t, o);
    await assert.rejects(w.c.add(w.sam.id, NOTES, back), refused('needs_key'));
    assert.ok(!w.tool.calls.some((c) => /register|token/.test(c.url)));
  }
  for (const resource of ['https://mcp.notes.dev/mcp/', 'https://mcp.notes.dev']) {
    const w = await setup(t, { about: { resource } });
    await w.signIn(); // its own, or the whole host it is on
  }
  const w = await setup(t, { register: false });
  await assert.rejects(w.c.add(w.sam.id, NOTES, back), refused('no_sign_in'));
  // A tool that has registration but turns archie away says so, apart from one that has none, and points to a key.
  const turned = await setup(t, { refuse: true });
  await assert.rejects(turned.c.add(turned.sam.id, NOTES, back), (e) => e.code === 'not_accepted' && /403/.test(e.message) && /key or token/.test(e.message));
});

test('an expiring sign-in is renewed before a run, and the new one is kept', async (t) => {
  const w = await setup(t);
  await w.signIn();
  await w.c.allow(w.sam.id, 'notes', 'scout', true);
  const token = async () => (await w.c.forSandbox(w.sam.id)).rules[0]?.headers.authorization;
  w.time += 44 * 60_000;
  assert.equal(await token(), 'Bearer access-1');
  w.time += 2 * 60_000; // less than a run's length left
  assert.equal(await token(), 'Bearer access-2');
  assert.equal(await token(), 'Bearer access-2');
  w.time += 46 * 60_000;
  w.tool.down = true;
  assert.equal(await token(), 'Bearer access-2', 'still good for a while');
  w.time += 60 * 60_000;
  let got = await w.c.forSandbox(w.sam.id);
  assert.deepEqual([got.rules, got.failed], [[], { [w.sam.bots.scout]: [{ name: 'notes', why: 'sign_in' }] }]);
  w.tool.down = false;
  assert.equal(await token(), 'Bearer access-3', 'a service that was down is asked again');
  w.time += 60 * 60_000;
  w.tool.refuse = { status: 400, error: 'invalid_grant' };
  got = await w.c.forSandbox(w.sam.id);
  assert.deepEqual(got.failed, { [w.sam.bots.scout]: [{ name: 'notes', why: 'sign_in' }] });
  assert.equal((await w.c.list(w.sam.id))[0].state, 'sign_in_again');
  w.tool.refuse = null;
  await w.signIn();
  assert.equal(await token(), 'Bearer access-4', 'signing in again brings it back, for the same bots');
  assert.equal(w.sealed.size, 1);
});

test('disconnecting during a renewal leaves nothing behind', async (t) => {
  const w = await setup(t);
  await w.signIn();
  await w.c.allow(w.sam.id, 'notes', 'scout', true);
  w.time += 50 * 60_000;
  w.tool.duringToken = () => w.c.remove(w.sam.id, 'notes');
  assert.deepEqual((await w.c.forSandbox(w.sam.id)).rules, []);
  assert.equal(w.sealed.size, 0);
});

test('a renewal that ends while its entry is being deleted does not write it again', async (t) => {
  const w = await setup(t);
  await w.signIn();
  await w.c.allow(w.sam.id, 'notes', 'scout', true);
  w.time += 50 * 60_000;
  let removing, go;
  const renewed = new Promise((r) => { go = r; });
  const remove = w.vault.delete;
  // Deleted from the vault, not yet off the record: that is when the renewal comes back.
  w.tool.duringToken = () => new Promise((deleted) => {
    w.vault.delete = async (k) => { await remove(k); deleted(); await renewed; };
    removing = w.c.remove(w.sam.id, 'notes');
  });
  assert.deepEqual((await w.c.forSandbox(w.sam.id)).rules, []);
  assert.equal(w.sealed.size, 0);
  go();
  await removing;
  assert.equal((await w.db.query('SELECT 1 FROM connection_secrets')).rows.length, 0);
});

test('no vault entry is ever off the record before it is deleted', async (t) => {
  const w = await setup(t);
  const onRecord = async () => (await w.db.query('SELECT ref FROM connection_secrets ORDER BY ref')).rows.map((r) => r.ref);
  const change = (key) => w.c.add(w.sam.id, { ...KEYED, key }, back);
  // Two changes at once: one of them stays, and nothing of the other.
  await change('key-number-0');
  const set = w.vault.set;
  let waiting = 2;
  let go;
  const both = new Promise((r) => { go = r; });
  w.vault.set = async (...a) => { waiting -= 1; if (!waiting) go(); await both; return set(...a); };
  const done = await Promise.allSettled([change('key-number-1'), change('key-number-2')]);
  w.vault.set = set;
  assert.ok(done.some((d) => d.status === 'fulfilled'));
  assert.equal(w.sealed.size, 1);
  assert.equal((await w.c.list(w.sam.id))[0].state, 'ready');
  // A delete that fails is done again later: the tool stays on the list until then.
  const del = w.vault.delete;
  w.vault.delete = async () => { throw new Error('vault down'); };
  await assert.rejects(w.c.remove(w.sam.id, 'keyed'), /vault down/);
  await w.c.settled(w.sam.id, await w.c.forSandbox(w.sam.id));
  assert.deepEqual([(await w.c.list(w.sam.id))[0].state, w.sealed.size], ['removing', 1]);
  assert.ok((await onRecord()).includes([...w.sealed.keys()][0]));
  w.vault.delete = del;
  await w.c.remove(w.sam.id, 'keyed');
  await w.c.settled(w.sam.id, await w.c.forSandbox(w.sam.id));
  assert.deepEqual([w.sealed.size, await w.c.list(w.sam.id), await onRecord()], [0, [], []]);
  // A write that comes after its tool was disconnected doesn't happen.
  let late;
  let free;
  w.vault.set = async (...a) => { const held = new Promise((r) => { free = r; }); late(); await held; return set(...a); };
  const there = new Promise((r) => { late = r; });
  const slow = change('key-number-5');
  await there;
  await w.c.remove(w.sam.id, 'keyed');
  await w.c.settled(w.sam.id, await w.c.forSandbox(w.sam.id));
  free();
  await assert.rejects(slow, refused('changed'));
  assert.deepEqual([w.sealed.size, await w.c.list(w.sam.id), await onRecord()], [0, [], []]);
  // One that failed without a clear answer stays on record until it's deleted.
  w.vault.set = async () => { throw new Error('no answer'); };
  await assert.rejects(change('key-number-4'), /no answer/);
  w.vault.set = set;
  assert.equal((await onRecord()).length, 1);
  await w.c.remove(w.sam.id, 'keyed');
  await w.c.settled(w.sam.id, await w.c.forSandbox(w.sam.id));
  assert.deepEqual([await w.c.list(w.sam.id), await onRecord()], [[], []]);
  // One in use stays.
  await change('key-number-3');
  await w.c.settled(w.sam.id, { gone: [], taken: [] });
  assert.deepEqual([w.sealed.size, await onRecord()], [1, [...w.sealed.keys()]]);
});

test('someone it is not open for gets no tools, and can still disconnect the ones they had', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  assert.equal((await w.c.forSandbox(w.sam.id)).rules.length, 1);
  const started = await w.c.add(w.sam.id, { name: 'notes', url: 'https://mcp.notes.dev/mcp' }, back);
  w.closed = true;
  await assert.rejects(w.c.finish(w.sam.id, w.tool.signIn(started.signIn)), refused('not_open'));
  await assert.rejects(w.c.add(w.sam.id, { ...KEYED, key: 'another-key' }, back), refused('not_open'));
  await assert.rejects(w.c.allow(w.sam.id, 'keyed', 'scout', true), refused('not_open'));
  assert.deepEqual(await w.c.forSandbox(w.sam.id), { any: true, rules: [], bots: {}, failed: {}, idle: [], gone: [], taken: [] });
  await w.c.allow(w.sam.id, 'keyed', 'scout', false);
  await w.c.remove(w.sam.id, 'keyed');
  assert.equal(w.sealed.size, 0);
  // Without being told who it's for, it's for nobody.
  await assert.rejects(createConnections({ db: w.db, vault: w.vault }).add(w.sam.id, KEYED, back), refused('not_open'));
});

test('a key that is also in the address is not saved', async (t) => {
  const w = await setup(t);
  await assert.rejects(w.c.add(w.sam.id, { ...KEYED, url: `https://keyed.docs.dev/${KEYED.key}/mcp` }, back), refused('key_in_address'));
  assert.deepEqual([await w.c.list(w.sam.id), w.sealed.size], [[], 0]);
});

test('an account deleted while a key is being saved leaves no key', async (t) => {
  const w = await setup(t);
  const { set } = w.vault;
  w.vault.set = async (...a) => { await w.db.query('DELETE FROM users WHERE id = $1', [w.sam.id]); return set(...a); };
  await assert.rejects(w.c.add(w.sam.id, KEYED, back), refused('changed'));
  assert.equal(w.sealed.size, 0);
});

test('an account is not marked for deletion while a key is being put on record', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections' }, async (t) => {
  const w = await setup(t);
  const other = await connect(process.env.TEST_DATABASE_URL);
  t.after(() => other.close());
  await other.exec(`SET search_path TO ${w.db.schema}; BEGIN`);
  let marked = false;
  let marking;
  w.vault.set = async () => {
    marking = w.db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [w.sam.id]).then(() => { marked = true; });
    await new Promise((r) => { setTimeout(r, 300); });
    assert.equal(marked, false, 'it waits until the record can be seen');
    await other.exec('COMMIT');
    return false;
  };
  await assert.rejects(createConnections({ db: other, vault: w.vault, open: async () => true }).add(w.sam.id, KEYED, back));
  await marking;
  assert.equal(marked, true);
});

test('a tool that is removed at the very moment it is connected again from the chat stays gone', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections' }, async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  const { rows: [{ mark }] } = await w.db.query("UPDATE connections SET status = 'error' WHERE user_id = $1 RETURNING id::text || '.' || conn_gen AS mark", [w.sam.id]);
  const other = await connect(process.env.TEST_DATABASE_URL);
  t.after(() => other.close());
  await other.exec(`SET search_path TO ${w.db.schema}; BEGIN`);
  await other.query('DELETE FROM connections WHERE user_id = $1', [w.sam.id]);
  let done = false;
  const saving = assert.rejects(w.c.add(w.sam.id, { ...KEYED, key: 'a-newer-key', bot: w.sam.bots.scout, was: mark }, back), refused('changed')).finally(() => { done = true; });
  await new Promise((r) => { setTimeout(r, 300); });
  const waited = !done;
  await other.exec('COMMIT');
  await saving;
  assert.ok(waited, 'it was in the middle of saving');
  assert.deepEqual(await w.c.list(w.sam.id), []);
});

test('taking a tool from a bot again tries the sandbox again', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  let fail = true;
  const c = createConnections({ db: w.db, vault: w.vault, apply: async (u) => { if (fail) throw new Error('no sandbox'); w.applied.push(u); } });
  await assert.rejects(c.allow(w.sam.id, 'keyed', 'scout', false), /no sandbox/);
  fail = false;
  await c.allow(w.sam.id, 'keyed', 'scout', false);
  assert.deepEqual(w.applied, [w.sam.id]);
});

test('a tool taken away is noted until the sandbox is without it, and once more if it was taken away again meanwhile', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  assert.equal(await w.c.pending(w.sam.id), false);
  await w.c.allow(w.sam.id, 'keyed', 'scout', false);
  const got = await w.c.forSandbox(w.sam.id);
  await w.c.settled(w.kim.id, got);
  assert.deepEqual([await w.c.pending(w.sam.id), await w.c.pending(w.kim.id)], [true, false]);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  await w.c.allow(w.sam.id, 'keyed', 'scout', false);
  await w.c.settled(w.sam.id, got);
  assert.equal(await w.c.pending(w.sam.id), true, 'the later one is not settled by the earlier look');
  await w.c.settled(w.sam.id, await w.c.forSandbox(w.sam.id));
  assert.equal(await w.c.pending(w.sam.id), false);
});

test('disconnecting removes the key at once, and the tool once the sandbox is without it', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  await w.c.remove(w.sam.id, 'keyed');
  assert.equal(w.sealed.size, 0);
  assert.deepEqual(w.applied, [w.sam.id]);
  assert.equal((await w.c.list(w.sam.id))[0].state, 'removing');
  await assert.rejects(w.c.add(w.sam.id, KEYED, back), refused('being_removed'));
  const got = await w.c.forSandbox(w.sam.id);
  assert.deepEqual([got.rules, got.bots, got.failed, got.gone.length], [[], {}, {}, 1]);
  await w.c.settled(w.kim.id, got);
  assert.equal((await w.c.list(w.sam.id)).length, 1, "someone else's can't be cleared");
  await w.c.settled(w.sam.id, got);
  assert.deepEqual(await w.c.list(w.sam.id), []);
  await w.c.add(w.sam.id, KEYED, back);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  await w.c.allow(w.sam.id, 'keyed', 'scout', false);
  assert.equal(w.applied.length, 2, 'taking it from a bot reaches the sandbox too');
  assert.deepEqual((await w.c.forSandbox(w.sam.id)).rules, []);
});

test('one key per address, one address per name, eight tools', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  await assert.rejects(w.c.add(w.sam.id, { ...KEYED, name: 'other', url: 'https://keyed.docs.dev/elsewhere' }, back), refused('address_taken'));
  await assert.rejects(w.c.add(w.sam.id, { ...KEYED, url: 'https://keyed2.docs.dev/mcp' }, back), refused('name_taken'));
  await w.c.add(w.sam.id, { ...KEYED, key: 'newer-key' }, back);
  assert.deepEqual([...w.sealed.values()], [JSON.stringify({ access: 'newer-key' })], 'a new key replaces the old one');
  for (let i = 1; i < 8; i++) await w.c.add(w.sam.id, { name: `t${i}`, url: `https://t${i}.docs.dev/`, key: 'key-of-sam' }, back);
  await assert.rejects(w.c.add(w.sam.id, { name: 't8', url: 'https://t8.docs.dev/', key: 'key-of-sam' }, back), refused('too_many'));
  await w.c.add(w.kim.id, KEYED, back);
  await w.db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [w.kim.id]);
  await assert.rejects(w.c.add(w.kim.id, KEYED, back), refused('changed'));
  const none = createConnections({ db: w.db, vault: null, open: async () => true });
  await assert.rejects(none.add(w.sam.id, KEYED, back), refused('not_configured'));
});

test('a key the vault cannot give back fails that one tool, and the person\'s other tools still work', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  await w.signIn();
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  await w.c.allow(w.sam.id, 'notes', 'scout', true);
  await w.c.allow(w.sam.id, 'notes', 'writer', true);
  const real = w.vault.get;
  for (const broken of [() => { throw new Error('Unsupported state or unable to authenticate data'); }, () => 'not json{']) {
    const silent = console.error; console.error = () => {};
    w.vault.get = async (ref) => (ref === w.sam.keyedRef ? broken() : real(ref));
    const { rows: [k] } = await w.db.query("SELECT secret_ref FROM connections WHERE user_id = $1 AND name = 'keyed'", [w.sam.id]);
    w.sam.keyedRef = k.secret_ref;
    try {
      const got = await w.c.forSandbox(w.sam.id);
      assert.deepEqual(got.rules.map((r) => r.host), ['mcp.notes.dev'], 'the working tool is still set up');
      assert.deepEqual(got.failed, { [w.sam.bots.scout]: [{ name: 'keyed', why: 'key' }] }, 'the broken one is down for its bot only');
      assert.ok(got.bots[w.sam.bots.scout].some((x) => x.name === 'notes') && got.bots[w.sam.bots.writer].some((x) => x.name === 'notes'));
    } finally { console.error = silent; }
  }
});

test('asking for a key without a refresh never signs in again, even when the token is about to run out; asking normally does', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, NOTES, back);
  await w.signIn();
  const row = async () => (await w.db.query('SELECT * FROM connections WHERE user_id = $1 AND name = $2', [w.sam.id, NOTES.name])).rows[0];
  w.time += 46 * 60_000; // inside the margin before it ends
  w.tool.access = 'renewed-token-8';
  const calls = w.tool.calls.length;
  const kept = await w.c.key(await row(), { refresh: false });
  assert.equal(w.tool.calls.length, calls, 'no request to the service');
  assert.notEqual(kept, 'renewed-token-8', 'only what is in hand, not a renewed one');
  assert.equal(await w.c.key(await row()), 'renewed-token-8', 'asked normally it renews');
  assert.ok(w.tool.calls.length > calls);
});

test('two at once who find the token about to end renew it once, and both get the new one', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, NOTES, back);
  await w.signIn();
  const row = async () => (await w.db.query('SELECT * FROM connections WHERE user_id = $1 AND name = $2', [w.sam.id, NOTES.name])).rows[0];
  w.time += 46 * 60_000;
  const [a, b] = [await row(), await row()];
  const n = w.tool.n;
  assert.deepEqual(await Promise.all([w.c.key(a), w.c.key(b)]), ['access-2', 'access-2']);
  assert.equal(w.tool.n, n + 1);
  assert.equal((await row()).status, 'active');
  w.time += 46 * 60_000;
  assert.equal(await w.c.key(await row()), 'access-3', 'and the next time it renews again');
});

test('taken off or signed out at any point of connecting: nothing is switched on and no key stays; what they had is only replaced by someone who may', async (t) => {
  for (const by of ['open', 'claim']) {
    for (let n = 1; ; n++) {
      const w = await setup(t);
      const { set } = w.vault;
      let vault = false;
      w.vault.set = async (k, v, { allowed }) => set(k, v, { allowed: async () => { vault = true; try { return await allowed(); } finally { vault = false; } } });
      const asked = [];
      let counting = false;
      const over = (who) => async (tx) => {
        if (!counting || who !== by) return false;
        asked.push(tx ? 'in the transaction' : vault ? 'under the lock' : 'before');
        return asked.length >= n;
      };
      const c = createConnections({ db: w.db, vault: w.vault, fetch: w.tool.fetch, now: () => w.time, open: async (_, tx) => !await over('open')(tx) });
      const claim = async (tx) => { if (await over('claim')(tx)) throw Object.assign(new Error('signed out'), { code: 'signed_out' }); };
      await c.add(w.sam.id, KEYED, back);
      const had = [...w.sealed.keys()];
      counting = true;
      let err = null;
      try { await c.add(w.sam.id, { ...KEYED, key: 'a-newer-key' }, { ...back, claim }); } catch (e) { err = e; }
      const [tool] = await c.list(w.sam.id);
      if (!err) {
        assert.deepEqual(asked.slice(-3), ['in the transaction', 'under the lock', 'in the transaction']);
        assert.equal(tool.state, 'ready');
        break;
      }
      assert.equal(err.code, by === 'open' ? 'not_open' : 'signed_out', `lost at ${n}`);
      assert.ok(![...w.sealed.values()].join().includes('a-newer-key'), `lost at ${n}: the key is gone`);
      const recorded = asked.includes('under the lock');
      if (!recorded) assert.deepEqual([tool.state, [...w.sealed.keys()]], ['ready', had], `lost at ${n}: what they had goes on`);
      else {
        assert.notEqual(tool.state, 'ready', `lost at ${n}`);
        assert.deepEqual((await w.db.query('SELECT ref FROM connection_secrets')).rows, [], `lost at ${n}`);
      }
      assert.ok(n < 20);
    }
  }
});

test('at the relay a sandbox gets its address, never a key or a tool\'s own; only for the tools it is on for, and none without an address', async (t) => {
  const w = await setup(t);
  await w.c.add(w.sam.id, KEYED, back);
  await w.c.add(w.sam.id, { name: 'linear', url: 'https://mcp.linear.app/mcp', key: 'linear-key-of-sam' }, back);
  for (const n of ['keyed', 'linear']) await w.c.allow(w.sam.id, n, 'scout', true);
  const at = (relay) => createConnections({ db: w.db, vault: { get: async () => { throw new Error('a key was read'); } }, open: async () => true, relay }).forSandbox(w.sam.id);
  const RELAY = { url: 'https://archie.test/relay/v1' };
  await createConnections({ db: w.db, vault: {}, open: async () => true, relay: RELAY }).allow(w.sam.id, 'keyed', 'scout', true); // the yes the relay needs
  const on = await at(RELAY);
  assert.equal(on.relay, true);
  assert.deepEqual(on.rules, [{ host: 'archie.test', headers: null }]);
  const at1 = async (name) => ({ name, url: 'https://archie.test/relay/v1', connectionId: (await w.db.query('SELECT id FROM connections WHERE name = $1', [name])).rows[0].id });
  assert.deepEqual(on.bots, { [w.sam.bots.scout]: [await at1('keyed'), await at1('linear')] }, 'their own server as Linear, and only for the bot it is on for');
  assert.deepEqual(on.failed, {});
  const none = await at({ url: null });
  assert.deepEqual([none.rules, Object.values(none.bots).flat()], [[], []]);
  assert.ok(['keyed', 'linear'].every((n) => JSON.stringify(none.failed).includes(n)));
  const offIn = async (relay) => (await createConnections({ db: w.db, vault: {}, relay }).list(w.sam.id)).filter((x) => x.off).map((x) => x.name);
  assert.deepEqual([await offIn(null), await offIn({ url: 'https://archie.test/relay/v1' }), await offIn({ url: null })], [[], [], ['keyed', 'linear']], 'and the page is told the same');
});

test('at the relay every well-known tool is offered, each off for every bot until it is turned on; an address the card can\'t show is not connected', async (t) => {
  const w = await setup(t);
  const c = createConnections({ db: w.db, vault: w.vault, open: async () => true, relay: { url: 'https://archie.test/relay/v1' } });
  assert.deepEqual(c.presets(), PRESETS);
  for (const name of ['exa', 'honeycomb']) await c.add(w.sam.id, { name, url: PRESETS.find((p) => p.name === name).url, key: `key-for-${name}` }, back);
  const got = await c.forSandbox(w.sam.id);
  assert.deepEqual([got.rules, got.bots, got.failed], [[], {}, {}]);
  await c.allow(w.sam.id, 'exa', 'writer', true);
  assert.deepEqual(Object.entries((await c.forSandbox(w.sam.id)).bots).map(([b, l]) => [b, l.map((x) => x.name)]), [[w.sam.bots.writer, ['exa']]]);
  const odd = { name: 'mine', url: 'https://mcp.mine.dev/mcp?tools=all', key: 'key-of-mine' };
  await assert.rejects(c.add(w.sam.id, odd, back), refused('address_extra'));
  // One from before the relay stays connected, but can't be turned on; and one that was on gets no run.
  assert.equal((await w.c.add(w.sam.id, odd, back)).name, 'mine', 'without the relay there is no card to show it on');
  await assert.rejects(c.allow(w.sam.id, 'mine', 'scout', true), refused('address_extra'));
  assert.deepEqual([(await c.forSandbox(w.sam.id)).bots[w.sam.bots.scout], (await c.list(w.sam.id)).map((x) => [x.name, x.state, x.asks])], [undefined, [['exa', 'ready', true], ['honeycomb', 'ready', true], ['mine', 'address', true]]]);
  await w.c.allow(w.sam.id, 'mine', 'scout', true);
  const now = await c.forSandbox(w.sam.id);
  assert.deepEqual([now.bots[w.sam.bots.scout], now.failed, now.idle.find((x) => x.name === 'mine')], [undefined, {}, { name: 'mine', bots: [], why: 'address' }], 'turned on without the relay: off here');
  await w.db.query('UPDATE bot_connections SET with_approval = true');
  assert.deepEqual((await c.forSandbox(w.sam.id)).failed, { [w.sam.bots.scout]: [{ name: 'mine', why: 'address' }] }, 'and even with a yes on record no bot gets it');
  await c.allow(w.sam.id, 'mine', 'scout', false);
});

test('at the relay only a yes given there counts, for each bot by itself; without the relay every yes does', async (t) => {
  const w = await setup(t);
  const at = createConnections({ db: w.db, vault: w.vault, open: async () => true, relay: { url: 'https://archie.test/relay/v1' } });
  await w.c.add(w.sam.id, { name: 'mine', url: 'https://mcp.mine.dev/mcp', key: 'key-of-mine' }, back);
  const { scout, writer } = w.sam.bots;
  const seen = async (c) => { const x = await c.forSandbox(w.sam.id); return [Object.keys(x.bots).sort(), x.failed, (await c.list(w.sam.id)).find((r) => r.name === 'mine').bots]; };
  const [none, both] = [[[], {}, []], [[scout, writer].sort(), {}, ['scout', 'writer']]];
  for (const bot of ['scout', 'writer']) await w.c.allow(w.sam.id, 'mine', bot, true); // connected and turned on while there is no relay
  assert.deepEqual([await seen(at), await seen(w.c)], [none, both]);
  await at.allow(w.sam.id, 'mine', 'scout', true);
  assert.deepEqual([await seen(at), await seen(w.c)], [[[scout], {}, ['scout']], both], 'for that bot only, and nothing is taken away without the relay');
  await w.c.allow(w.sam.id, 'mine', 'scout', true); // said once more without the relay: the yes given there stays
  await w.c.allow(w.sam.id, 'mine', 'writer', true);
  assert.deepEqual(await seen(at), [[scout], {}, ['scout']], 'a yes without the relay is none there');
  await at.allow(w.sam.id, 'mine', 'writer', true);
  assert.deepEqual(await seen(at), both);
  await at.allow(w.sam.id, 'mine', 'scout', false);
  await w.c.allow(w.sam.id, 'mine', 'scout', true); // off, and then on without the relay
  assert.deepEqual([await seen(at), await seen(w.c)], [[[writer], {}, ['writer']], both], 'off ends the yes');
});

test('Linear goes on as it was: turned on without the relay, it is on at the relay', async (t) => {
  const w = await setup(t);
  const at = createConnections({ db: w.db, vault: w.vault, open: async () => true, relay: { url: 'https://archie.test/relay/v1' } });
  await w.c.add(w.sam.id, { name: 'linear', url: 'https://mcp.linear.app/mcp', key: 'key-of-linear' }, back);
  await w.c.allow(w.sam.id, 'linear', 'scout', true);
  assert.deepEqual([Object.keys((await at.forSandbox(w.sam.id)).bots), (await at.list(w.sam.id))[0].bots], [[w.sam.bots.scout], ['scout']]);
});

test('GitHub works only at the relay: without it, it can\'t be connected, and one connected before gets no key into a sandbox', async (t) => {
  const w = await setup(t);
  const vault = { get: async () => { throw new Error('a key was read'); }, set: async (k, v, { allowed }) => allowed(), delete: async () => {} };
  const at = (relay) => createConnections({ db: w.db, vault, open: async () => true, relay });
  const [on, off, clean] = [{ url: 'https://archie.test/relay/v1' }, null, { url: null }].map(at);
  const github = { ...on.presets().find((p) => p.name === 'github'), key: 'github-key-of-sam' };
  for (const c of [off, clean]) {
    assert.ok(!c.presets().some((p) => p.name === 'github') && c.presets().some((p) => p.name === 'linear'));
    await assert.rejects(c.add(w.sam.id, github, back), { code: 'not_yet' });
  }
  assert.equal((await w.db.query('SELECT 1 FROM connections')).rows.length, 0);
  await on.add(w.sam.id, github, back);
  assert.deepEqual((await on.forSandbox(w.sam.id)).bots, {}, 'for no bot until the owner turns it on');
  await on.allow(w.sam.id, 'github', 'scout', true);
  assert.deepEqual(Object.values((await on.forSandbox(w.sam.id)).bots).flat().map((x) => [x.name, x.url]), [['github', 'https://archie.test/relay/v1']]);
  assert.equal((await on.list(w.sam.id))[0].state, 'ready');
  for (const c of [off, clean]) {
    const got = await c.forSandbox(w.sam.id);
    assert.deepEqual([got.rules, got.bots, Object.values(got.failed)], [[], {}, [[{ name: 'github', why: c === clean ? 'off' : 'approvals' }]]]);
    assert.equal((await c.list(w.sam.id))[0].state, 'off');
  }
});

test('GitHub written another way is GitHub all the same, or no address: without the relay none can be connected, and none has a key put into a sandbox', async (t) => {
  const w = await setup(t);
  const read = [];
  const vault = { get: async (k) => { read.push(k); return { access: 'github-key-of-sam' }; }, set: async (k, v, { allowed }) => allowed(), delete: async () => {} };
  const at = (relay) => createConnections({ db: w.db, vault, open: async () => true, relay });
  const [on, off] = [at({ url: 'https://archie.test/relay/v1' }), at(null)];
  const add = (c, host) => c.add(w.sam.id, { name: 'gh', url: `https://${host}/mcp/`, key: 'github-key-of-sam' }, back);
  for (const host of ['API.GitHubCopilot.com', 'api.githubcopilot.com:443', 'api%2Egithubcopilot.com', 'api\u3002githubcopilot.com', '\uff41pi.githubcopilot.com', 'api.github\u00adcopilot.com', 'api.github\tcopilot.com']) {
    await assert.rejects(add(off, host), { code: 'not_yet' }, host);
    await add(on, host); // connected while the relay was on, which is off by now
    await on.allow(w.sam.id, 'gh', 'scout', true);
    assert.equal((await w.db.query('SELECT host FROM connections')).rows[0].host, 'api.githubcopilot.com', host);
    const got = await off.forSandbox(w.sam.id);
    assert.deepEqual([got.rules, got.bots, Object.values(got.failed)], [[], {}, [[{ name: 'gh', why: 'approvals' }]]], host);
    await w.db.query('DELETE FROM connections');
  }
  for (const [host, code] of [['api.githubcopilot.com.', 'bad_address'], ['api.githubcopilot.com%2e', 'bad_address'], ['api.githubcopilot.com:8443', 'bad_address'], ['x@api.githubcopilot.com', 'key_in_address'],
    ['githubcopilot.com', 'reserved_address'], ['api.business.githubcopilot.com', 'reserved_address'], ['x.api.githubcopilot.com', 'reserved_address']]) {
    for (const c of [off, on]) await assert.rejects(add(c, host), { code }, host);
  }
  assert.deepEqual(read, [], 'its key was never read');
});

test('Notion works only at the relay: without it, it can\'t be connected, and one connected before gets no key into a sandbox', async (t) => {
  const w = await setup(t);
  const vault = { get: async () => { throw new Error('a key was read'); }, set: async (k, v, { allowed }) => allowed(), delete: async () => {} };
  const at = (relay) => createConnections({ db: w.db, vault, open: async () => true, relay, fetch: async () => { throw new Error('something was sent'); } });
  const [on, ...without] = [{ url: 'https://archie.test/relay/v1' }, null, { url: null }].map(at);
  const { name, url } = on.presets().find((p) => p.name === 'notion');
  for (const c of without) {
    assert.ok(!c.presets().some((p) => p.name === 'notion'));
    await assert.rejects(c.add(w.sam.id, { name, url }, back), { code: 'not_yet' });
  }
  await w.db.query(`INSERT INTO connections (user_id, name, provider, url, host, auth, secret_ref, status) VALUES ($1, $2, 'mcp:notion', $3, 'mcp.notion.com', 'sign_in', 'x', 'active')`, [w.sam.id, name, url]);
  assert.deepEqual((await on.forSandbox(w.sam.id)).bots, {}, 'for no bot until the owner turns it on');
  await on.allow(w.sam.id, name, 'scout', true);
  assert.deepEqual(Object.values((await on.forSandbox(w.sam.id)).bots).flat().map((x) => [x.name, x.url]), [[name, 'https://archie.test/relay/v1']]);
  for (const c of without) {
    const got = await c.forSandbox(w.sam.id);
    assert.deepEqual([got.rules, got.bots, Object.values(got.failed)], [[], {}, [[{ name, why: c === without[1] ? 'off' : 'approvals' }]]]);
    assert.equal((await c.list(w.sam.id))[0].state, 'off');
  }
});

test('everyday look-ups are there only with the relay and what the service needs, take no key, and don\'t use up the room for tools', async (t) => {
  const w = await setup(t);
  const at = (everyday, relay = { url: 'https://archie.test/relay/v1' }) => createConnections({ db: w.db, vault: w.vault, open: async () => true, fetch: w.tool.fetch, relay, everyday });
  const all = at(offered('ops@archie.example'));
  const some = at(offered(null));
  const [weather, books] = ['weather', 'books'].map((n) => EVERYDAY.find((e) => e.name === n));
  assert.deepEqual([all.everyday().length, some.everyday().map((e) => e.name), at(offered(null), null).everyday(), at(offered(null), { url: null }).everyday()], [8, ['books', 'tv', 'currency', 'pages', 'nearby'], [], []]);
  assert.ok(all.everyday().every((e) => !('calls' in e)));
  for (const c of [some, at(offered('ops@archie.example'), null)]) await assert.rejects(c.add(w.sam.id, { name: 'weather', url: weather.url }, back), refused('not_yet'));
  await all.add(w.sam.id, { name: 'weather', url: weather.url, key: 'typed-by-mistake' }, back);
  assert.deepEqual([w.sealed.size, (await all.list(w.sam.id))[0].auth], [0, 'none']);
  await all.allow(w.sam.id, 'weather', 'scout', true);
  assert.equal((await some.list(w.sam.id))[0].state, 'off', 'the contact was taken away');
  assert.deepEqual((await some.forSandbox(w.sam.id)).bots, {});
  // The weather that is off takes no room either.
  for (let i = 0; i < MAX_TOOLS; i += 1) await some.add(w.sam.id, { name: `t${i}`, url: `https://t${i}.docs.dev/mcp`, key: `key-number-${i}` }, back);
  for (const c of [all, some]) await assert.rejects(c.add(w.sam.id, { name: 'more', url: 'https://more.docs.dev/mcp', key: 'key-number-9' }, back), refused('too_many'));
  await all.add(w.sam.id, { name: 'books', url: books.url }, back);
  assert.equal((await some.list(w.sam.id)).find((x) => x.name === 'weather').everyday, weather.sends, 'still known as a look-up');
});

test('nothing but the look-up itself can be saved at its address, however that is typed', async (t) => {
  const w = await setup(t);
  const c = createConnections({ db: w.db, vault: w.vault, open: async () => true, fetch: async () => assert.fail('nothing is asked'), relay: { url: 'https://archie.test/relay/v1' }, everyday: offered('ops@archie.example') });
  const { url } = EVERYDAY.find((e) => e.name === 'books');
  await c.add(w.sam.id, { name: 'books', url }, back);
  await c.allow(w.sam.id, 'books', 'scout', true);
  for (const typed of [url.slice(0, -1), url.toUpperCase(), ` ${url} `, `${url}#x`, `${url}./`, url.replace('https://', 'https:')]) {
    await c.add(w.sam.id, { name: 'books', url: typed, key: 'sams-own-key-1' }, back);
    const [row] = await c.list(w.sam.id);
    assert.deepEqual([row.url, row.auth, !!row.everyday, row.bots, w.sealed.size], [url, 'none', true, ['scout'], 0], typed);
  }
  for (const typed of [`${url}mcp`, `${url}?x=1`, `${url.slice(0, -1)}:8443/`]) for (const name of ['books', 'mine']) {
    await assert.rejects(c.add(w.sam.id, { name, url: typed, key: 'sams-own-key-1' }, back), refused('bad_address'), typed);
  }
  assert.equal((await c.list(w.sam.id)).length, 1);
  // One with a key that got there between the first look and the write: the write itself leaves it as it is.
  const tv = EVERYDAY.find((e) => e.name === 'tv');
  let first = true;
  const claim = async (tx) => {
    if (first) await tx.query("INSERT INTO connections (user_id, provider, name, url, host, auth, secret_ref, status) VALUES ($1, 'mcp:tv', 'tv', $2, $3, 'key', 'x', 'active')", [w.sam.id, tv.url, new URL(tv.url).hostname]);
    first = false;
  };
  await assert.rejects(c.add(w.sam.id, { name: 'tv', url: tv.url }, { ...back, claim }), refused('changed'));
  assert.equal((await c.list(w.sam.id)).find((x) => x.name === 'tv').auth, 'key');
});

test('a tool somebody connected at a service\'s own address stays theirs: it never turns into a look-up, and neither does its key or its bots', async (t) => {
  const w = await setup(t);
  const c = createConnections({ db: w.db, vault: w.vault, open: async () => true, fetch: w.tool.fetch, relay: { url: 'https://archie.test/relay/v1' }, everyday: offered('ops@archie.example') });
  await c.add(w.sam.id, { name: 'books', url: 'https://openlibrary.org/', key: 'sams-own-key-1' }, back);
  await c.allow(w.sam.id, 'books', 'scout', true);
  await assert.rejects(c.add(w.sam.id, { name: 'books', url: EVERYDAY.find((e) => e.name === 'books').url }, back), refused('name_taken'));
  const [row] = await c.list(w.sam.id);
  assert.deepEqual([row.url, row.auth, row.asks, row.everyday, row.bots, w.sealed.size], ['https://openlibrary.org/', 'key', true, undefined, ['scout'], 1]);
  const tv = EVERYDAY.find((e) => e.name === 'tv');
  await w.db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, secret_ref, status) VALUES ($1, 'mcp:tv', 'tv', $2, $3, 'key', 'x', 'active')", [w.sam.id, tv.url, new URL(tv.url).hostname]);
  await assert.rejects(c.add(w.sam.id, { name: 'tv', url: tv.url }, back), refused('name_taken'), 'also not one with a key at that very address');
});

test('what can be offered here follows the relay and the settings', () => {
  const everyday = offered('someone@archie.test');
  const names = (o) => toolsHere(o).ready.map((r) => r.name);
  const relay = { url: 'https://archie.test/relay/v1' };
  assert.ok(names({ relay, everyday }).includes('weather') && toolsHere({ relay, everyday }).relay);
  assert.ok(!names({ relay, everyday: offered(null) }).includes('weather'));
  assert.ok(!names({ everyday }).some((n) => everyday.some((e) => e.name === n)), 'look-ups are answered by the relay');
  assert.deepEqual([toolsHere({ relay: { url: null } }).off, toolsHere({}).off], [true, false]);
  const { connects } = toolsHere({ relay, everyday });
  assert.ok(connects.length && connects.every((c) => ['key', 'sign_in', 'app'].includes(c.how) && c.host && !Object.hasOwn(c, 'url')));
  assert.ok(!connects.some((c) => names({ relay, everyday }).includes(c.name)), 'those need nothing');
  const { counts } = toolsHere({ relay });
  assert.deepEqual([counts({ host: 'x.dev', approved: false }), counts({ host: 'x.dev', approved: true }), counts({ host: 'mcp.linear.app', approved: false })], [false, true, true]);
  assert.ok(toolsHere({}).counts({ host: 'x.dev', approved: false }));
});

test('the database knows the same tools without a key as this package: a new or changed one needs a migration (packages/db/src/bot-tools.js)', () => {
  const ours = [...EVERYDAY.map((e) => ({ name: e.name, url: new URL(e.url).href, lookUp: true })), ...PRESETS.filter((p) => p.how === 'open').map((p) => ({ name: p.name, url: new URL(p.url).href, lookUp: false }))];
  const by = (x, y) => x.name.localeCompare(y.name);
  assert.deepEqual([...KEYLESS_TOOLS].sort(by), ours.sort(by));
  assert.equal(MOST_TOOLS, MAX_TOOLS);
  const ready = toolsHere({ relay: { url: 'https://archie.test/relay/v1' }, everyday: EVERYDAY }).ready;
  assert.deepEqual(ready.map(({ name, url }) => ({ name, url })).sort(by), ours.map(({ name, url }) => ({ name, url })), 'and the form offers them at that very address');
});

test('what a bot does in Discord or Slack itself is turned on only for one whose own app there works', async (t) => {
  const w = await setup(t);
  const relay = { url: 'https://archie.test/relay/v1' };
  const at = (everyday, o = {}) => createConnections({ db: w.db, vault: w.vault, open: async () => true, fetch: async () => assert.fail('nothing is asked'), relay, everyday, ...o });
  const c = at(offered(null, { ownApps: true }));
  const { id, bots } = w.sam;
  const [discord, slack] = ['discord', 'slack'].map((n) => { const { name, url } = EVERYDAY.find((e) => e.name === n); return { name, url }; });
  await assert.rejects(at(offered(null)).add(id, discord, back), refused('not_yet'), 'no own apps here');
  await assert.rejects(c.add(id, { ...discord, bot: bots.scout }, back), refused('needs_own_app'));
  assert.deepEqual(await c.list(id), [], 'refused before anything is kept');
  await c.add(id, discord, back);
  await assert.rejects(c.allow(id, 'discord', 'scout', true), refused('needs_own_app'));
  assert.equal((await c.forSandbox(id)).could, undefined);
  const app = (who, bot, n) => w.db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $3, 'App', 7)", [bot, who, String(n)]);
  await app(id, bots.scout, 100);
  await app(w.kim.id, w.kim.bots.scout, 200);
  assert.deepEqual((await c.forSandbox(id)).could, { [bots.scout]: ['Discord'] }, 'its own bots only');
  assert.equal((await at(offered(null)).forSandbox(id)).could, undefined);
  await assert.rejects(c.allow(id, 'discord', 'writer', true), refused('needs_own_app'), 'another bot of theirs has one');
  await assert.rejects(c.add(id, { ...slack, bot: bots.scout }, back), refused('needs_own_app'), 'its app is in Discord');
  await w.db.query("UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", [bots.scout]);
  await assert.rejects(c.allow(id, 'discord', 'scout', true), refused('needs_own_app'), 'one that works');
  await w.db.query("UPDATE bot_discord_apps SET status = 'ok' WHERE bot_id = $1", [bots.scout]);
  await c.allow(id, 'discord', 'scout', true);
  const [row] = await c.list(id);
  assert.deepEqual([row.bots, row.asks, row.everyday], [['scout'], true, undefined], 'not a look-up of archie\'s');
  assert.equal(row.acts, 'discord');
  assert.deepEqual([c.acts().map((e) => [e.name, e.acts]), c.everyday().some((e) => e.acts || ['discord', 'slack'].includes(e.name))], [[['discord', 'discord'], ['slack', 'slack']], false], 'told apart from the look-ups');
  assert.deepEqual([at(offered(null)).acts(), at(offered(null, { ownApps: true }), { relay: null }).acts()], [[], []], 'only where it can be used');
  const got = await at(offered(null, { ownApps: true }), { db: asService(w.db, 'worker') }).forSandbox(id);
  assert.deepEqual([got.bots[bots.scout].map((x) => [x.name, x.url]), got.could], [[['discord', relay.url]], undefined], 'with the rights the worker has');
  await w.db.query("UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", [bots.scout]);
  await c.allow(id, 'discord', 'scout', false); // turning it off never needs the app
  assert.deepEqual((await c.list(id))[0].bots, []);
  // Its app is gone between the question and the save: connected, as other bots of theirs may use it, and not on for this one.
  const app1 = (q, status) => q.query('UPDATE bot_discord_apps SET status = $2 WHERE bot_id = $1', [bots.scout, status]);
  await app1(w.db, 'ok');
  await assert.rejects(c.add(id, { ...discord, bot: bots.scout }, { ...back, claim: async (tx) => { if (tx) await app1(tx, 'broken'); } }), refused('needs_own_app'));
  assert.deepEqual((await c.list(id)).map((x) => [x.name, x.state, x.bots]), [['discord', 'ready', []]]);
  await app1(w.db, 'ok');
  // Where bots can't have an app of their own (any more), one that is connected isn't turned on, and can be turned off.
  const without = at(offered(null));
  await assert.rejects(without.allow(id, 'discord', 'scout', true), refused('not_yet'));
  assert.deepEqual((await c.list(id))[0].bots, []);
  await c.allow(id, 'discord', 'scout', true);
  await without.allow(id, 'discord', 'scout', false);
  assert.deepEqual((await c.list(id))[0].bots, []);
});

test('an app that goes away while its tool is being turned on: the save waits for that, and turns nothing on', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL: two connections' }, async (t) => {
  const w = await setup(t);
  const { id, bots } = w.sam;
  const c = createConnections({ db: asService(w.db, 'web'), vault: w.vault, open: async () => true, fetch: async () => assert.fail('nothing is asked'), relay: { url: 'https://archie.test/relay/v1' }, everyday: offered(null, { ownApps: true }) });
  const { name, url } = EVERYDAY.find((e) => e.name === 'discord');
  await w.db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '100', '100', 'App', 7)", [bots.scout, id]);
  await c.add(id, { name, url }, back);
  let over = false; let saving;
  await w.db.transaction(async (tx) => {
    await tx.query("UPDATE bot_discord_apps SET status = 'disabled' WHERE bot_id = $1", [bots.scout]);
    saving = c.allow(id, 'discord', 'scout', true).then(() => 'on', (err) => err.code).finally(() => { over = true; });
    await new Promise((r) => { setTimeout(r, 400); });
    assert.equal(over, false, 'it waits');
  });
  assert.equal(await saving, 'needs_own_app');
  assert.deepEqual((await c.list(id))[0].bots, []);
  await w.db.query("UPDATE bot_discord_apps SET status = 'ok' WHERE bot_id = $1", [bots.scout]);
  await c.allow(id, 'discord', 'scout', true);
  assert.deepEqual((await c.list(id))[0].bots, ['scout'], 'with the rights the web program has');
});

test("a bot's first tool is turned on while its Slack app is replaced: both are done, neither waits for the other", { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL: three connections' }, async (t) => {
  const w = await setup(t);
  const { id, bots } = w.sam;
  const web = asService(w.db, 'web');
  const c = createConnections({ db: web, vault: w.vault, open: async () => true, fetch: async () => assert.fail('nothing is asked'), relay: { url: 'https://archie.test/relay/v1' }, everyday: offered(null, { ownApps: true }) });
  const { name, url } = EVERYDAY.find((e) => e.name === 'slack');
  await w.db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T77', 'U77')", [id]);
  const replace = async () => {
    const { rows: [{ gen }] } = await web.query("SELECT gen FROM slack_secret_reserve($1, $2, 'A77', 0)", [id, bots.scout]);
    return () => web.query("SELECT slack_app_attach($1, $2, 'A77', 'T77', 'UBOT', 'App', $3) AS n", [bots.scout, id, gen]).then(({ rows }) => rows[0].n, (err) => err.code);
  };
  assert.equal(await (await replace())(), 1);
  await c.add(id, { name, url }, back);
  assert.equal((await w.db.query('SELECT had_tools FROM bots WHERE id = $1', [bots.scout])).rows[0].had_tools, false, 'its first: the save writes the bot too');
  const attach = await replace();
  const pause = () => new Promise((r) => { setTimeout(r, 300); });
  let saving; let replacing;
  await w.db.transaction(async (tx) => {
    await tx.query("SELECT 1 FROM connections WHERE user_id = $1 AND provider = 'mcp:slack' FOR UPDATE", [id]);
    saving = c.allow(id, 'slack', 'scout', true).then(() => 'on', (err) => err.code); // has the app, and waits here
    await pause();
    replacing = attach();
    await pause();
  });
  assert.deepEqual(await Promise.all([saving, replacing]), ['on', 1]);
  assert.deepEqual((await c.list(id))[0].bots, ['scout']);
});

/** Google's sign-in, played: only its token address answers, and anything else fails the test. */
async function withCalendar(t) {
  const w = await setup(t);
  w.google = { sent: [], refuse: null };
  const fetch = async (url, o = {}) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token', 'nothing else is asked');
    const q = Object.fromEntries(new URLSearchParams(o.body));
    w.google.sent.push(q);
    if (w.google.during) await w.google.during();
    if (w.google.refuse) return { status: w.google.refuse[0], headers: {}, text: JSON.stringify({ error: w.google.refuse[1] }) };
    const first = q.grant_type === 'authorization_code';
    return { status: 200, headers: {}, text: JSON.stringify({ access_token: `google-access-${w.google.sent.length}`, expires_in: 3600, ...(first ? { refresh_token: 'google-refresh' } : {}) }) };
  };
  const at = (relay) => createConnections({ db: w.db, vault: w.vault, open: async () => true, fetch, now: () => w.time, relay });
  w.on = at({ url: 'https://archie.test/relay/v1' });
  w.without = [at(null), at({ url: null })];
  const { name, url } = w.on.presets().find((p) => p.name === 'google-calendar');
  w.tool = { name, url };
  w.app = { ...w.tool, clientId: '123456-abc.apps.googleusercontent.com', clientSecret: 'google-secret-of-sam' };
  w.start = async (tool = w.app, who = w.sam) => new URL((await w.on.add(who.id, tool, back)).signIn);
  w.come = (to, q = {}) => w.on.finish(w.sam.id, { state: to.searchParams.get('state'), code: 'good', iss: 'https://accounts.google.com', redirectUri: to.searchParams.get('redirect_uri'), ...q });
  w.secret = async () => JSON.parse(w.sealed.get((await w.db.query("SELECT secret_ref FROM connections WHERE status = 'active'")).rows[0].secret_ref));
  return w;
}

test('Google Calendar: they sign in with an app of their own, to read only, and it is used again when they sign in again', async (t) => {
  const w = await withCalendar(t);
  const to = await w.start();
  const q = Object.fromEntries(to.searchParams);
  assert.equal(to.origin + to.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual([q.client_id, q.access_type, q.prompt, q.code_challenge_method, 'resource' in q], [w.app.clientId, 'offline', 'consent', 'S256', false]);
  assert.deepEqual(q.scope.split(' ').map((s) => s.replace('https://www.googleapis.com/auth/', '')), ['calendar.calendarlist.readonly', 'calendar.events.readonly', 'calendar.events.freebusy']);
  assert.ok(!to.href.includes(w.app.clientSecret), 'the secret is in no address');
  assert.equal(w.on.presets(back.redirectUri).find((p) => p.name === w.tool.name).back, q.redirect_uri, 'the page says the very address Google is given');
  await w.come(to);
  const [sent] = w.google.sent;
  assert.deepEqual([sent.client_id, sent.client_secret, sent.redirect_uri, 'resource' in sent], [w.app.clientId, w.app.clientSecret, q.redirect_uri, false]);
  assert.equal((await w.on.list(w.sam.id))[0].state, 'ready');
  // An hour later: a new token, with the same app.
  const { rows: [row] } = await w.db.query("SELECT * FROM connections WHERE status = 'active'");
  w.time += 3600_000;
  assert.match(await w.on.key(row), /^google-access-2$/);
  assert.deepEqual([w.google.sent[1].grant_type, w.google.sent[1].refresh_token, w.google.sent[1].client_secret, 'resource' in w.google.sent[1]], ['refresh_token', 'google-refresh', w.app.clientSecret, false]);
  // Signing in again asks for nothing they gave already. Somebody else has none of it.
  const again = await w.start(w.tool);
  assert.equal(again.searchParams.get('client_id'), w.app.clientId);
  await w.come(again);
  assert.equal((await w.secret()).clientSecret, w.app.clientSecret);
  await assert.rejects(w.start(w.tool, w.kim), { code: 'needs_app' });
});

test('Gmail: the same app and way back as for the calendar, and the sign-in asks to read mail and nothing more', async (t) => {
  const w = await withCalendar(t);
  const calendar = new URL((await w.on.add(w.sam.id, w.app, back)).signIn);
  const { name, url } = w.on.presets().find((p) => p.name === 'gmail');
  const q = Object.fromEntries((await w.start({ name, url, clientId: w.app.clientId, clientSecret: w.app.clientSecret })).searchParams);
  assert.deepEqual([q.scope, q.client_id, q.access_type, q.redirect_uri], ['https://www.googleapis.com/auth/gmail.readonly', w.app.clientId, 'offline', calendar.searchParams.get('redirect_uri')]);
  for (const on of w.without) assert.ok(!on.presets().some((p) => p.name === 'gmail'), 'only where every call goes through archie');
});

test('Google Calendar: without an app, with half of one or a wrong one, nothing is saved', async (t) => {
  const w = await withCalendar(t);
  await assert.rejects(w.start(w.tool), { code: 'needs_app' });
  for (const clientId of [undefined, '', 'sam@example.com', '123456-abc.apps.googleusercontent.com.evil.dev', 'https://123456-abc.apps.googleusercontent.com', w.app.clientSecret]) {
    await assert.rejects(w.start({ ...w.app, clientId }), { code: 'bad_app_id' }, String(clientId));
  }
  await assert.rejects(w.start({ ...w.app, clientSecret: '' }), (e) => /key/.test(e.code));
  assert.equal(w.google.sent.length, 0, 'the secret went nowhere');
  w.google.refuse = [401, 'invalid_client'];
  await assert.rejects(w.come(await w.start()), { code: 'app_refused' });
  w.google.refuse = [400, 'invalid_grant'];
  await assert.rejects(w.come(await w.start()), { code: 'sign_in_over' });
  w.google.refuse = null;
  const to = await w.start();
  await assert.rejects(w.come(to, { iss: 'https://accounts.evil.dev' }));
  assert.deepEqual([w.sealed.size, (await w.db.query("SELECT 1 FROM connections WHERE status = 'active'")).rows.length], [0, 0]);
});

test('Google Calendar works only at the relay: without it, it can\'t be connected, and one connected before gets no key into a sandbox', async (t) => {
  const w = await withCalendar(t);
  for (const c of w.without) {
    assert.ok(!c.presets(back.redirectUri).some((p) => p.name === w.tool.name));
    await assert.rejects(c.add(w.sam.id, w.app, back), { code: 'not_yet' });
  }
  await w.come(await w.start());
  await w.on.allow(w.sam.id, w.tool.name, 'scout', true);
  assert.deepEqual(Object.values((await w.on.forSandbox(w.sam.id)).bots).flat().map((x) => [x.name, x.url]), [[w.tool.name, 'https://archie.test/relay/v1']]);
  for (const c of w.without) {
    const got = await c.forSandbox(w.sam.id);
    assert.deepEqual([got.rules, got.bots], [[], {}]);
    assert.equal((await c.list(w.sam.id))[0].state, 'off');
  }
});

test('Google Calendar: a sign-in brings nothing back once it was disconnected, and never replaces a newer one', async (t) => {
  const w = await withCalendar(t);
  const rows = async () => (await w.db.query("SELECT secret_ref FROM connections WHERE status <> 'revoked'")).rows.map((r) => r.secret_ref);
  await w.come(await w.start());
  let again = await w.start(w.tool);
  await w.on.remove(w.sam.id, w.tool.name);
  let sent = w.google.sent.length;
  await assert.rejects(w.come(again), { code: 'sign_in_expired' });
  assert.deepEqual([w.google.sent.length, w.sealed.size, await rows()], [sent, 0, []], 'Google isn\'t asked');
  await w.db.query('DELETE FROM connections WHERE user_id = $1', [w.sam.id]); // the sandbox is known to be without it

  // Disconnected, and connected anew, by another process of the web service: this one still has the sign-in.
  const replace = async () => {
    await w.db.query("DELETE FROM connections WHERE user_id = $1", [w.sam.id]);
    await w.db.query(`WITH c AS (INSERT INTO connections (user_id, name, provider, url, host, auth, secret_ref, status) VALUES ($1, $2, 'mcp:' || $2, $3, 'calendarmcp.googleapis.com', 'sign_in', 'newer', 'active') RETURNING user_id)
      INSERT INTO connection_secrets (ref, user_id) SELECT 'newer', user_id FROM c`, [w.sam.id, w.tool.name, w.tool.url]);
    w.sealed.set('newer', '{"access":"newer"}');
  };
  await w.come(await w.start());
  again = await w.start(w.tool);
  await replace();
  sent = w.google.sent.length;
  await assert.rejects(w.come(again), { code: 'changed' });
  assert.deepEqual([w.google.sent.length, w.sealed.get('newer'), await rows()], [sent, '{"access":"newer"}', ['newer']]);

  // And in the moment Google is answering, removed or replaced: with the kept app, or one typed again.
  for (const how of [w.tool, w.app]) {
    for (const change of [replace, () => w.db.query('DELETE FROM connections WHERE user_id = $1', [w.sam.id])]) {
      await w.db.query('DELETE FROM connections WHERE user_id = $1', [w.sam.id]);
      await w.db.query("DELETE FROM connection_secrets WHERE ref = 'newer'");
      await w.come(await w.start());
      again = await w.start(how);
      w.google.during = change;
      await assert.rejects(w.come(again), { code: 'changed' });
      w.google.during = null;
      const left = await rows();
      assert.deepEqual(left, change === replace ? ['newer'] : []);
      if (left.length) assert.equal(w.sealed.get('newer'), '{"access":"newer"}');
    }
  }

  // Removed for good right after it was looked at, before the sign-in is under way: it doesn't pass for a new one.
  await w.db.query('DELETE FROM connections WHERE user_id = $1', [w.sam.id]);
  await w.db.query("DELETE FROM connection_secrets WHERE ref = 'newer'");
  await w.come(await w.start());
  const { query } = w.db;
  let looks = 0;
  w.db.query = async (text, params) => {
    const found = await query.call(w.db, text, params);
    if (/FROM connections WHERE user_id = \$1 AND provider LIKE 'mcp:%'/.test(text) && !looks++) await query.call(w.db, 'DELETE FROM connections WHERE user_id = $1', [w.sam.id]);
    return found;
  };
  again = await w.start(w.app);
  w.db.query = query;
  assert.ok(looks);
  sent = w.google.sent.length;
  await assert.rejects(w.come(again), { code: 'changed' });
  assert.deepEqual([w.google.sent.length, await rows()], [sent, []]);

  // The first sign-in, while another one connects it.
  await w.db.query('DELETE FROM connections WHERE user_id = $1', [w.sam.id]);
  await w.db.query("DELETE FROM connection_secrets WHERE ref = 'newer'");
  again = await w.start();
  w.google.during = replace;
  await assert.rejects(w.come(again), { code: 'changed' });
  w.google.during = null;
  assert.deepEqual([await rows(), w.sealed.get('newer')], [['newer'], '{"access":"newer"}']);

  // A new app for the one that is there takes its place.
  await w.come(await w.start());
  assert.equal((await rows()).length, 1);
  assert.notDeepEqual(await rows(), ['newer']);
});

test('a client secret is only taken at Google Calendar\'s own address, and a key never there', async (t) => {
  const w = await withCalendar(t);
  const { clientId, clientSecret } = w.app;
  for (const more of [{ clientId, clientSecret }, { clientSecret }, { clientId }, { clientId, clientSecret, key: 'some-key-of-sam' }]) {
    for (const url of [KEYED.url, 'https://calendarmcp.googleapis.com/other']) await assert.rejects(w.start({ name: 'other', url, ...more }), { code: 'bad_address' }, url);
  }
  for (const more of [{}, { clientId }, { clientId, clientSecret }]) await assert.rejects(w.start({ ...w.tool, ...more, key: 'some-key-of-sam' }), { code: 'needs_app' });
  assert.deepEqual([w.google.sent.length, w.sealed.size, (await w.db.query('SELECT 1 FROM connections')).rows.length], [0, 0, 0]);
});
