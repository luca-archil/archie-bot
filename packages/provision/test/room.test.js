// How many people's machines may run at once, and ids of things that aren't ours in archie's database.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect, migrateUp } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { createFakeArchil } from '../src/fake-archil.js';
import { sending } from '../src/locks.js';
import { createPgLocks, createPgRoom, createPgStore, createProvisioner, MachineLimitError } from '../src/index.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const newUser = async () => (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
const users = (n) => Promise.all(Array.from({ length: n }, newUser));
const holders = async () => (await db.query('SELECT user_id FROM machine_slots ORDER BY slot')).rows.map((r) => r.user_id);
const up = async () => false;
const down = async () => true;

const LOOKS = new Set(['getDisk', 'getSandbox', 'listSandboxesByLabels', 'listAllSandboxIds', 'buildImage']);
/** People with machines on a fake Archil, all in the same database. */
async function setup({ max = 2, ...opts } = {}) {
  await db.query('DELETE FROM machine_slots');
  const api = createFakeArchil({ onRun: async () => ({ stdout: `${JSON.stringify({ type: 'result', status: 'succeeded', reply: 'hi' })}\n` }) });
  const { imageId } = await api.buildImage({ dockerfile: 'FROM x' });
  const prov = createProvisioner({ api, store: createPgStore(db), locks: createPgLocks(db, { ttlMs: 2000, pollMs: 10, graceMs: 2000 }), room: createPgRoom(db, { max }),
    imageId, approvedImageId: imageId, settle: { waitMs: 40, retryMs: 5, callMs: 200 }, ...opts });
  const bot = async (userId) => (await db.query("INSERT INTO bots (user_id, name) VALUES ($1, 'b' || substr(gen_random_uuid()::text, 1, 8)) RETURNING id", [userId])).rows[0].id;
  const row = async (userId) => (await db.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  const changes = () => api.calls.filter(([op]) => !LOOKS.has(op));
  const running = () => [...api.sandboxes.values()].filter((s) => s.status === 'running').length;
  const keyed = createProvisioner({ api, store: createPgStore(db), locks: createPgLocks(db, { ttlMs: 2000, pollMs: 10, graceMs: 2000 }), room: createPgRoom(db, { max }),
    imageId, approvedImageId: imageId, settle: { waitMs: 40, retryMs: 5, callMs: 200 }, claudeKey: async () => 'their-key' });
  // Tools as with ARCHIE_RELAY=clean, or clearTools would refuse whatever the ids are.
  const cleaning = createProvisioner({ api, store: createPgStore(db), locks: createPgLocks(db, { ttlMs: 2000, pollMs: 10, graceMs: 2000 }), room: createPgRoom(db, { max }), imageId, approvedImageId: imageId,
    tools: { forSandbox: async () => ({ relay: true, rules: [], bots: {}, failed: {}, gone: [], taken: [], any: false }), settled: async () => {} } });
  return { api, prov, keyed, cleaning, bot, row, changes, running, imageId };
}
const full = (byArchil) => (err) => err instanceof MachineLimitError && err.byArchil === byArchil;

test('places: no more than there are, the same one again for the same person, and free again when the machine is down', async () => {
  await db.query('DELETE FROM machine_slots');
  const room = createPgRoom(db, { max: 2 });
  const [a, b, c] = await users(3);
  assert.deepEqual([await room.take(a, up), await room.take(b, up), await room.take(c, up)], [true, true, false]);
  assert.equal(await room.take(a, up), true);
  assert.deepEqual(await holders(), [a, b]);
  assert.equal(await room.take(c, async () => { throw new Error('no answer'); }), false, 'unclear: it stays theirs');
  assert.equal(await room.take(c, async (id) => id === b), true);
  assert.deepEqual(await holders(), [a, c]);
  await db.query('DELETE FROM users WHERE id = $1', [a]);
  assert.deepEqual(await holders(), [c]);
});

test('places: many at the same moment, over several processes', async () => {
  await db.query('DELETE FROM machine_slots');
  const ids = await users(12);
  const got = await Promise.all(ids.map((u) => createPgRoom(db, { max: 5 }).take(u, up)));
  assert.equal(got.filter(Boolean).length, 5);
  assert.equal((await holders()).length, 5);
});

test('places: many at the same moment, each on its own connection, also when one comes free', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL' }, async (t) => {
  const links = await Promise.all(Array.from({ length: 8 }, async () => {
    const c = await connect(process.env.TEST_DATABASE_URL);
    t.after(() => c.close());
    await c.exec(`SET search_path TO ${db.schema}`);
    return c;
  }));
  for (let round = 0; round < 10; round++) {
    await db.query('DELETE FROM machine_slots');
    const ids = await users(8);
    const got = await Promise.all(ids.map((u, i) => createPgRoom(links[i], { max: 3 }).take(u, up)));
    assert.equal(got.filter(Boolean).length, 3);
    // All three machines are down. Their people want them again while the others want the places.
    const again = await Promise.all(ids.map((u, i) => createPgRoom(links[i], { max: 3 }).take(u, down)));
    assert.ok(again.some(Boolean));
    assert.ok((await holders()).length <= 3);
    // The number is lowered: whoever gets the place then is the only one.
    const { rows } = await db.query('SELECT user_id FROM machine_slots');
    const one = await Promise.all(rows.map(({ user_id }, i) => createPgRoom(links[i], { max: 1 }).take(user_id, up)));
    assert.equal(one.filter(Boolean).length, rows.length === 1 ? 1 : 0);
  }
});

test("places: one isn't taken back while its machine is being changed, or when it was taken again meanwhile", async () => {
  await db.query('DELETE FROM machine_slots');
  const room = createPgRoom(db, { max: 1 });
  const [a, b] = await users(2);
  await room.take(a, up);
  for (const col of ['change_until', 'busy_until']) {
    await db.query(`INSERT INTO user_locks (user_id, ${col}) VALUES ($1, now() + interval '1 minute')`, [a]);
    assert.equal(await room.take(b, down), false, col);
    await db.query('DELETE FROM user_locks WHERE user_id = $1', [a]);
  }
  assert.equal(await room.take(b, async () => { await room.take(a, up); return true; }), false);
  // The change begins while we look.
  assert.equal(await room.take(b, async () => { await db.query("INSERT INTO user_locks (user_id, busy_until) VALUES ($1, now() + interval '1 minute')", [a]); return true; }), false);
  assert.deepEqual(await holders(), [a]);
});

test('places: a lower number holds at once', async () => {
  await db.query('DELETE FROM machine_slots');
  const [a, b, c, d] = await users(4);
  for (const u of [a, b, c]) await createPgRoom(db, { max: 3 }).take(u, up);
  const room = createPgRoom(db, { max: 2 });
  assert.equal(await room.take(c, up), false, 'theirs is above the number, and the others fill it');
  assert.deepEqual(await holders(), [a, b, c], 'it still counts');
  assert.equal(await room.take(d, async (id) => id === a), false, 'two still run');
  assert.equal(await room.take(d, async (id) => id === b), true);
  assert.equal(await room.take(c, up), true, 'one of the two now');
  assert.deepEqual(await holders(), [d, c]);
  for (const max of [0, 1.5, NaN, undefined]) assert.throws(() => createPgRoom(db, { max }), TypeError);
});

test('a low place is no way past a lowered number', async () => {
  const w = await setup({ max: 3 });
  const [a, b, c] = await users(3);
  for (const u of [a, b, c]) await w.prov.provisionUser(u);
  w.api.forceStatus((await w.row(a)).sandbox_id, 'paused');
  const lower = createProvisioner({ api: w.api, store: createPgStore(db), locks: createPgLocks(db), room: createPgRoom(db, { max: 2 }), imageId: w.imageId });
  await assert.rejects(lower.resumeUser(a), full(false));
  assert.equal(w.running(), 2);
  w.api.forceStatus((await w.row(b)).sandbox_id, 'paused');
  await lower.resumeUser(a);
  assert.deepEqual([w.running(), (await holders()).toSorted()], [2, [a, c].toSorted()]);
});

test('a machine that was asked for and never heard of keeps its place until it is surely down', async () => {
  const w = await setup({ max: 1 });
  const [a, b] = await users(2);
  const create = w.api.createSandbox;
  w.api.createSandbox = async (spec) => { await create(spec); throw new Error('the connection broke'); };
  await assert.rejects(w.prov.provisionUser(a), /connection broke/);
  w.api.createSandbox = create;
  const [made] = w.api.sandboxes.keys();
  assert.equal((await w.row(a)).sandbox_id, null);
  const sent = async () => (await db.query('SELECT extract(epoch FROM now() - create_sent_at)::int AS s FROM machine_slots WHERE user_id = $1', [a])).rows[0].s;
  assert.ok(Number.isInteger(await sent()) && await sent() < 60);
  const later = (age) => db.query(`UPDATE machine_slots SET taken_at = now() - interval '1 day', create_sent_at = now() - $1::interval WHERE user_id = $2`, [age, a]);
  const forget = () => db.query('DELETE FROM user_locks'); // the time in which nobody else may change it is over
  const no = async (why) => { await assert.rejects(w.prov.provisionUser(b), full(false), why); assert.equal(w.running() <= 1, true); };
  await forget();
  await later('59 minutes');
  w.api.forceStatus(made, 'paused');
  await no('it may not be in the list yet, or start again');
  await later('61 minutes');
  w.api.forceStatus(made, 'running');
  await no('the list shows it running');
  const list = w.api.listSandboxesByLabels;
  w.api.listSandboxesByLabels = async () => { throw new Error('no answer'); };
  await no('no list, so not sure');
  w.api.listSandboxesByLabels = list;
  // Asking again gets a clear no, as the name is taken. That says nothing about the first.
  await assert.rejects(w.prov.provisionUser(a), (err) => err.status === 409);
  await forget();
  assert.ok(await sent() > 60 * 60, 'the first is still noted');
  w.api.forceStatus(made, 'paused');
  await w.prov.provisionUser(b);
  assert.deepEqual([await holders(), w.running()], [[b], 1]);
});

test('a machine that was clearly refused, or is on record, is not waited for', async () => {
  const w = await setup({ max: 1 });
  const [a, b] = await users(2);
  const create = w.api.createSandbox;
  w.api.createSandbox = async () => { throw Object.assign(new Error('no'), { status: 400 }); };
  await assert.rejects(w.prov.provisionUser(a), (err) => err.status === 400);
  await w.prov.provisionUser(b).catch(() => {});
  w.api.createSandbox = create;
  await w.prov.provisionUser(b);
  assert.deepEqual((await db.query('SELECT user_id, create_sent_at FROM machine_slots')).rows, [{ user_id: b, create_sent_at: null }]);
});

test("a no to the second try says nothing about a first that wasn't answered", async () => {
  const w = await setup({ max: 1 });
  const [a, b] = await users(2);
  // The SDK sends some requests again by itself.
  w.api.createSandbox = async () => { sending.getStore().unclear = true; throw Object.assign(new Error('taken'), { status: 409 }); };
  await assert.rejects(w.prov.provisionUser(a), (err) => err.status === 409);
  await db.query('DELETE FROM user_locks');
  await assert.rejects(w.prov.provisionUser(b), full(false));
});

test('a late no to an older request leaves a newer one noted', async () => {
  await db.query('DELETE FROM machine_slots');
  const [a, b] = await users(2);
  const room = createPgRoom(db, { max: 1 });
  await room.take(a, up);
  const older = await room.creating(a);
  const newer = await room.creating(a);
  await older();
  assert.equal(await room.take(b, async (id, sent) => sent === null), false);
  await newer();
  assert.equal(await room.take(b, async (id, sent) => sent === null), false, 'the older was never answered while it counted');
});

test('at the number, nothing that would start a machine changes anything, and nobody is stopped for it', async () => {
  const w = await setup({ max: 2 });
  const [a, b, c] = await users(3);
  const bot = await w.bot(c);
  await w.prov.provisionUser(c);
  await w.prov.addBot(c, bot);
  await w.prov.pauseUser(c);
  await w.prov.provisionUser(a);
  await w.prov.provisionUser(b);
  assert.equal(w.running(), 2, "a paused machine's place is used");
  const d = await newUser();
  const extra = await w.bot(c);
  const run = { event: { text: 'hi' } };
  const tries = { provisionUser: () => w.prov.provisionUser(d), addBot: () => w.prov.addBot(c, extra), removeBot: () => w.prov.removeBot(c, bot), runBot: () => w.prov.runBot(c, bot, run),
    resumeUser: () => w.prov.resumeUser(c), checkClaude: () => w.prov.checkClaude(c), applyClaudeKey: () => w.prov.applyClaudeKey(c), tryClaudeKey: () => w.prov.tryClaudeKey(c, 'key', async () => true),
    openLogin: () => w.prov.openLogin(c, { cols: 80, rows: 24, onOutput() {} }) };
  for (const status of ['paused', 'stopped']) {
    w.api.forceStatus((await w.row(c)).sandbox_id, status);
    for (const [name, go] of Object.entries(tries)) {
      const before = w.changes().length;
      await assert.rejects(go(), full(false), `${name} ${status}`);
      assert.equal(w.changes().length, before, `${name} ${status}`);
    }
  }
  assert.equal(w.running(), 2);
  // These start nothing. Then someone's machine pauses by itself.
  assert.equal(await w.prov.pauseUser(c), 'stopped');
  await w.prov.provisionUser(a);
  w.api.forceStatus((await w.row(a)).sandbox_id, 'paused');
  assert.equal((await w.prov.runBot(c, bot, run)).result.reply, 'hi');
  assert.deepEqual((await holders()).toSorted(), [b, c].toSorted());
  assert.equal(w.running(), 2);
  await w.prov.deleteUser(b); // leaving needs no room
});

test('an earlier run on a paused machine that has to wait for room is a wait, not an unresolved run', async () => {
  const w = await setup({ max: 1 });
  const [a, b] = await users(2);
  const bot = await w.bot(a);
  await w.prov.provisionUser(a);
  await w.prov.addBot(a, bot);
  const { sandbox_id: s } = await w.row(a);
  await db.query('INSERT INTO run_launches (handle, user_id, bot_id, sandbox_id, run_id) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), a, bot, s, 'old']);
  w.api.forceStatus(s, 'paused');
  await w.prov.provisionUser(b);
  await assert.rejects(w.prov.runBot(a, bot, { event: { text: 'hi' } }), full(false));
});

test('Archil has no room: the same, and no second machine', async () => {
  const w = await setup({ max: 5 });
  const [a, b] = await users(2);
  const bot = await w.bot(a);
  await w.prov.provisionUser(a);
  await w.prov.addBot(a, bot);
  const real = { ...w.api };
  const say = (op, status, code) => { w.api[op] = async () => { throw Object.assign(new Error('no'), { status, code }); }; };
  const { sandbox_id: s } = await w.row(a);
  for (const [op, state] of [['resumeSandbox', 'paused'], ['startSandbox', 'stopped']]) {
    w.api.forceStatus(s, state);
    for (const [status, code] of [[429], [503, 'no_capacity'], [503, 'runtime_retryable']]) {
      say(op, status, code);
      await assert.rejects(w.prov.runBot(a, bot, { event: { text: 'hi' } }), full(true), `${op} ${status}`);
    }
    say(op, 400, 'bad');
    await assert.rejects(w.prov.runBot(a, bot, { event: { text: 'hi' } }), (e) => !(e instanceof MachineLimitError));
    w.api[op] = real[op];
  }
  say('createSandbox', 429);
  await assert.rejects(w.prov.provisionUser(b), full(true));
  w.api.createSandbox = real.createSandbox;
  await w.prov.provisionUser(b);
  assert.equal([...w.api.sandboxes.values()].filter((x) => x.labels.user === b).length, 1);
});

test("an id of something that isn't ours, in any id column: refused before any change", async (t) => {
  const w = await setup({ max: 50 });
  // Spindle's, say, and another person's of ours.
  const other = await newUser();
  const otherBot = await w.bot(other);
  await w.prov.provisionUser(other);
  await w.prov.addBot(other, otherBot);
  await w.prov.addShared(other);
  const theirs = await w.row(other);
  const { rows: [{ disk_id: theirBotDisk }] } = await db.query('SELECT disk_id FROM bots WHERE id = $1', [otherBot]);
  const disk = (await w.api.createDisk({ name: 'spindle-agent-1', rootAttrs: {} })).id;
  const machine = (await w.api.createSandbox({ name: 'spindle-worker-1', imageId: theirs.sandbox_image_id, labels: { app: 'spindle' }, mounts: [{ diskId: disk, path: '/data' }] })).id;
  // Ours by name but without our labels, and the reverse: one match isn't enough.
  const columns = [['users', 'home_disk_id', [disk, theirs.home_disk_id]], ['users', 'profile_disk_id', [disk, theirs.profile_disk_id]], ['users', 'sandbox_id', [machine, theirs.sandbox_id]],
    ['users', 'shared_disk_id', [disk, theirs.shared_disk_id]],
    ['bots', 'disk_id', [disk, theirBotDisk]], ['run_launches', 'sandbox_id', [machine, theirs.sandbox_id]]];
  // Another person's id can't be on record twice, so theirs is taken off first.
  const { rows: known } = await db.query(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name ~ '(disk|sandbox|image)_id$' ORDER BY 1`);
  assert.deepEqual(known.map((r) => r.c).filter((c) => !['bots.sandbox_id', 'users.sandbox_image_id'].includes(c)), columns.map(([a, b]) => `${a}.${b}`).toSorted(),
    'a new id column belongs in this test (bots.sandbox_id is no longer used)');

  const run = { event: { text: 'hi' } };
  const calls = {
    provisionUser: (u) => w.prov.provisionUser(u), addBot: (u, b, b2) => w.prov.addBot(u, b2), makeBot: (u, b, b2) => w.prov.makeBot(u, { draft: async () => ({ botId: b2, write: { write: [] } }), publish: async () => {} }), removeBot: (u, b) => w.prov.removeBot(u, b), seedProfile: (u) => w.prov.seedProfile(u, 'index.md', 'x'), writeProfile: (u) => w.prov.writeProfile(u, async () => 'x'), writeAgents: (u, b) => w.prov.writeAgents(u, b, async () => 'x'),
    addShared: (u) => w.prov.addShared(u), eraseShared: (u) => w.prov.eraseShared(u, randomUUID()),
    runBot: (u, b) => w.prov.runBot(u, b, run), botMemory: (u, b) => w.prov.botMemory(u, b, { all: true }), botUndo: (u, b) => w.prov.botUndo(u, b, { list: true }), guestReply: (u, b) => w.keyed.guestReply(u, b, { id: 'g', bot: { name: 'x' }, message: { text: 'hi' } }), settle: (u) => w.prov.settle(u), openLogin: async (u) => (await w.prov.openLogin(u, { cols: 80, rows: 24, onOutput() {} })).done,
    checkClaude: (u) => w.prov.checkClaude(u), tryClaudeKey: (u) => w.prov.tryClaudeKey(u, 'key', async () => true), applyClaudeKey: (u) => w.prov.applyClaudeKey(u), applyTools: (u) => w.prov.applyTools(u), clearTools: (u) => w.cleaning.clearTools(u),
    pauseUser: (u) => w.prov.pauseUser(u), resumeUser: (u) => w.prov.resumeUser(u), deleteUser: (u) => w.prov.deleteUser(u),
  };
  assert.deepEqual(Object.keys(calls).toSorted(), Object.entries(w.prov).filter(([k, v]) => typeof v === 'function' && !['mountsFor', 'abandoned', 'listMachines'].includes(k)).map(([k]) => k).toSorted(),
    'a new operation belongs in this test');
  // These never use that id for anything, so they go on with what is theirs.
  const unused = { 'users.shared_disk_id': ['seedProfile', 'writeProfile', 'writeAgents', 'settle', 'pauseUser'], 'users.home_disk_id': ['seedProfile', 'writeProfile', 'writeAgents', 'settle', 'pauseUser'], 'users.profile_disk_id': ['writeAgents', 'settle', 'pauseUser'], 'users.sandbox_id': ['seedProfile', 'writeProfile', 'writeAgents', 'settle'], 'bots.disk_id': ['seedProfile', 'writeProfile', 'settle', 'pauseUser'], 'run_launches.sandbox_id': ['writeProfile', 'writeAgents', 'applyTools', 'addShared'] };
  for (const [table, column, ids] of columns) {
    for (const id of ids) {
      for (const state of ['running', 'paused', 'stopped']) {
        for (const [name, go] of Object.entries(calls)) {
          await t.test(`${table}.${column}, ${id === ids[0] ? 'a neighbour' : 'another person'}, ${state}: ${name}`, async () => {
            const u = await newUser();
            const [b, b2] = [await w.bot(u), await w.bot(u)];
            await w.prov.provisionUser(u);
            await w.prov.addBot(u, b);
            await w.prov.addShared(u);
            w.api.forceStatus((await w.row(u)).sandbox_id, state);
            if (table === 'users') { await db.query(`UPDATE users SET ${column} = NULL WHERE id = $1`, [other]); await db.query(`UPDATE users SET ${column} = $2 WHERE id = $1`, [u, id]); }
            else if (table === 'bots') { await db.query('UPDATE bots SET disk_id = NULL WHERE id = $1', [otherBot]); await db.query('UPDATE bots SET disk_id = $2 WHERE id = $1', [b, id]); }
            else await db.query('INSERT INTO run_launches (handle, user_id, bot_id, sandbox_id, run_id) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), u, b, id, 'old']);
            const from = w.changes().length;
            try {
              const refused = await go(u, b, b2).then((r) => { if (name === 'openLogin' && r.unresolved) throw new Error('unresolved'); return false; }, () => true);
              const made = w.changes().slice(from);
              assert.ok(!JSON.stringify(made).includes(id), 'never names it in a change');
              if (!unused[`${table}.${column}`].includes(name)) assert.deepEqual([refused, made.map((c) => c[0])], [true, []]);
            } finally {
              await db.query('DELETE FROM run_launches WHERE user_id = $1', [u]);
              await db.query('DELETE FROM users WHERE id = $1', [u]);
              for (const col of ['home_disk_id', 'profile_disk_id', 'sandbox_id', 'shared_disk_id']) await db.query(`UPDATE users SET ${col} = $2 WHERE id = $1`, [other, theirs[col]]);
              await db.query('UPDATE bots SET disk_id = $2 WHERE id = $1', [otherBot, theirBotDisk]);
            }
          });
        }
      }
    }
  }
});

test('a claim lost right before a machine is made: none is, and nobody waits for one that was never asked for', async () => {
  for (let n = 1; ; n++) {
    const { api, prov } = await setup({ max: 1 });
    const [a, b] = await users(2);
    let asked = 0;
    const gone = new Error('not theirs any more');
    let err = null;
    try { await prov.provisionUser(a, { claim: async () => { asked += 1; if (asked >= n) throw gone; } }); } catch (e) { err = e; }
    if (!err) { assert.ok(n > 3); break; }
    assert.equal(err, gone);
    assert.equal(api.calls.filter(([op]) => op === 'createSandbox').length, 0);
    assert.equal((await db.query('SELECT 1 FROM machine_slots WHERE create_sent_at IS NOT NULL')).rows.length, 0, `lost at ${n}`);
    await prov.provisionUser(b); // the only place is free for the next
    assert.ok(n < 30);
  }
});
