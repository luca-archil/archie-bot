// Locks and unfinished work across processes. Two lock objects on one database stand in for two processes: they share
// nothing but its rows.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { createFakeArchil } from '../src/fake-archil.js';
import { createLocalLocks, createPgLocks, createPgStore, createProvisioner, UnresolvedRunError } from '../src/index.js';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (ok) => { for (let i = 0; i < 400; i++) { if (await ok()) return; await sleep(10); } throw new Error('never happened'); };
const FAST = { ttlMs: 800, pollMs: 10, graceMs: 2000 };
const said = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })}\n`;

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const newUser = async () => (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
/** A process that dies: from then on none of its lock requests arrive. */
const mortal = () => {
  const p = { dead: false, query: (sql, ...a) => (p.dead && /user_locks/.test(sql) ? Promise.reject(new Error('dead')) : db.query(sql, ...a)) };
  return p;
};

test('locks: between processes, runs overlap, and a change waits for them and keeps them out', async () => {
  const [a, b] = [createPgLocks(db, FAST), createPgLocks(db, FAST)];
  const u = await newUser();
  const log = [];
  const open = [];
  const job = (locks, mode, name, user = u) => locks[mode](user, async (lease) => {
    log.push(`+${name}`);
    await new Promise((r) => { open.push(r); });
    assert.equal(await b.isLive(user, lease.id), true);
    log.push(`-${name}`);
    return name;
  });
  const runs = [job(a, 'run', 'r1'), job(b, 'run', 'r2')];
  await until(() => log.length === 2);
  const change = job(b, 'change', 'c');
  await sleep(1200); // longer than a lease lasts: the runs keep theirs alive
  assert.deepEqual(log.toSorted(), ['+r1', '+r2']);
  open.splice(0).forEach((r) => r());
  await Promise.all(runs);
  await until(() => log.includes('+c'));
  const later = job(a, 'run', 'r3');
  const other = job(a, 'run', 'elsewhere', await newUser());
  await until(() => log.includes('+elsewhere'));
  await sleep(50);
  assert.ok(!log.includes('+r3'));
  open.splice(0).forEach((r) => r());
  assert.equal(await change, 'c');
  await until(() => log.includes('+r3'));
  open.splice(0).forEach((r) => r());
  await Promise.all([later, other]);
  assert.deepEqual((await db.query('SELECT change_id, runs FROM user_locks WHERE user_id = $1', [u])).rows, [{ change_id: null, runs: {} }]);
});

test('locks: a transaction that owns the lock keeps others out until it is over, and one that lost it stops', async () => {
  const u = await newUser();
  await createPgLocks(db, FAST).change(u, async (lease) => {
    await db.transaction((tx) => lease.own(tx));
    await db.query('UPDATE user_locks SET change_id = $2 WHERE user_id = $1', [u, randomUUID()]); // somebody else's by now, unseen here
    await assert.rejects(db.transaction((tx) => lease.own(tx)), /lost the lock/);
  });
});

test('locks: only one of many processes gets a change, and a holder that failed lets go', async () => {
  const u = await newUser();
  let inside = 0;
  let most = 0;
  await Promise.all(Array.from({ length: 8 }, () => createPgLocks(db, FAST).change(u, async () => { most = Math.max(most, ++inside); await sleep(5); inside--; })));
  assert.equal(most, 1);
  const a = createPgLocks(db, FAST);
  await assert.rejects(a.change(u, async () => { throw new Error('broke'); }), /broke/);
  await createPgLocks(db, FAST).change(u, async () => {});
});

for (const mode of ['run', 'change']) {
  test(`locks: a ${mode} whose process is cut off is told before anyone else gets in`, async () => {
    const u = await newUser();
    const p = mortal();
    const order = [];
    let id;
    const cut = createPgLocks(p, FAST)[mode](u, async (lease) => {
      id = lease.id;
      p.dead = true;
      await new Promise((r) => { lease.signal.addEventListener('abort', r); });
      assert.equal(lease.signal.reason.cause, 'no answer within 640 ms of the last one');
      order.push('told');
    });
    await until(() => id);
    const b = createPgLocks(db, FAST);
    await b.change(u, async () => { order.push('next'); assert.equal(await b.isLive(u, id), false); });
    await cut;
    assert.deepEqual(order, ['told', 'next']);
  });
}

test('a lock the database no longer has is lost, and says so', async () => {
  const u = await newUser();
  await createPgLocks(db, FAST).change(u, async (lease) => {
    await db.query('UPDATE user_locks SET change_id = NULL WHERE user_id = $1', [u]);
    await new Promise((r) => { lease.signal.addEventListener('abort', r); });
    assert.equal(lease.signal.reason.cause, 'the database no longer had it');
  });
});

/** Two processes with a provisioner each, on the same Archil and database. */
async function pair(timing = FAST) {
  const userId = await newUser();
  const botId = (await db.query("INSERT INTO bots (user_id, name) VALUES ($1, 'a') RETURNING id", [userId])).rows[0].id;
  const alive = new Set();
  const api = createFakeArchil({
    onTerminal: (t) => { alive.add(t.argv[2]); },
    onRun: async ({ argv }) => {
      if (argv[1] === 'end') { alive.delete(argv[2]); return {}; }
      return { stdout: argv.includes('archie-cc-run') ? `${JSON.stringify({ type: 'result', status: 'succeeded' })}\n` : said };
    },
  });
  const { imageId } = await api.buildImage({ dockerfile: 'FROM x' });
  const process = (conn = db) => createProvisioner({ api, store: createPgStore(db), imageId, approvedImageId: imageId,
    locks: createPgLocks(conn, timing), settle: { waitMs: 40, retryMs: 5, callMs: 20 } });
  const first = mortal();
  const [web, worker] = [process(first), process()];
  await web.provisionUser(userId);
  await web.addBot(userId, botId);
  const bots = () => api.calls.filter(([m, , argv]) => m === 'run' && argv.includes('archie-cc-run')).length;
  return { userId, botId, api, alive, web, worker, first, bots };
}
const size = { cols: 80, rows: 24, onOutput: () => {} };
const up = { event: { kind: 'message', text: 'hi' } };

test('a worker waits for a sign-in that is open in another process, and does not end it', async () => {
  const w = await pair();
  const term = await w.web.openLogin(w.userId, size);
  const run = w.worker.runBot(w.userId, w.botId, up);
  await sleep(1200); // the sign-in outlives one lease
  assert.deepEqual([w.alive.size, w.bots()], [1, 0]);
  term.close();
  assert.equal((await term.done).unresolved, false);
  assert.equal((await run).result.status, 'succeeded');
});

test('a sign-in whose process died is ended by the next worker before a bot runs', async () => {
  const w = await pair();
  const term = await w.web.openLogin(w.userId, size);
  // It can't end anything itself either: the sandbox never hears from it again.
  w.first.dead = true;
  const { run } = w.api;
  let cut = true;
  w.api.run = async (...a) => { if (cut) throw new Error('no answer'); return run(...a); };
  assert.equal((await term.done).unresolved, true);
  assert.equal(w.alive.size, 1);
  cut = false;
  assert.equal((await w.worker.runBot(w.userId, w.botId, up)).result.status, 'succeeded');
  assert.equal(w.alive.size, 0);
  assert.deepEqual(await createPgStore(db).listLaunches(w.userId), []);
});

test("one process leaves another's live run of the same bot alone, and a changed worker still settles a dead one", async () => {
  const w = await pair();
  const { run } = w.api;
  const ended = [];
  let finish;
  w.api.run = async (id, argv, opts) => {
    if (argv[1] === 'end') ended.push(argv[2]);
    if (argv[1] !== 'start' || finish) return run(id, argv, opts);
    await new Promise((r) => { finish = r; });
    return run(id, argv, opts);
  };
  const long = w.web.runBot(w.userId, w.botId, up);
  await until(() => finish);
  const [{ handle }] = await createPgStore(db).listLaunches(w.userId);
  await w.worker.runBot(w.userId, w.botId, up);
  assert.ok(!ended.includes(handle), 'still running elsewhere');
  finish();
  assert.equal((await long).result.status, 'succeeded');

  await createPgStore(db).addLaunch({ handle: randomUUID(), userId: w.userId, botId: w.botId, sandboxId: [...w.api.sandboxes.keys()][0], runId: 'lost', leaseId: randomUUID() });
  await w.worker.runBot(w.userId, w.botId, up);
  assert.deepEqual(await createPgStore(db).listLaunches(w.userId), []);
});

const changes = (w) => w.api.calls.filter(([m]) => ['stopSandbox', 'startSandbox', 'resumeSandbox', 'pauseSandbox'].includes(m)).map(([m]) => m);
const anotherBot = async (w, name) => (await db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [w.userId, name])).rows[0].id;

test('a process that loses the lock while a stop is on its way starts nothing afterwards, and nobody gets in between', async () => {
  const w = await pair();
  const [b2, b3] = [await anotherBot(w, 'b'), await anotherBot(w, 'c')];
  const { stopSandbox } = w.api;
  let answer;
  w.api.stopSandbox = async (id) => {
    w.api.stopSandbox = stopSandbox;
    const r = await stopSandbox(id);
    await new Promise((ok) => { answer = ok; });
    return r;
  };
  const old = w.web.addBot(w.userId, b2);
  old.catch(() => {});
  await until(() => answer);
  w.first.dead = true;
  const before = changes(w).length;
  const next = w.worker.addBot(w.userId, b3);
  await sleep(1200); // longer than the lease, shorter than the grace of a change without an answer
  assert.equal(changes(w).length, before, 'the next one waits');
  answer();
  await assert.rejects(old, /lost the lock/);
  await next;
  assert.deepEqual(changes(w).slice(before), ['stopSandbox', 'startSandbox'].slice(-changes(w).slice(before).length), 'only the next one changed anything');
  const [box] = [...w.api.sandboxes.values()];
  assert.equal(box.status, 'running');
  assert.equal(box.mounts.length, 5, 'home, profile and all three bots');
});

test('a change that was never answered: the next one looks at the sandbox first, and waits while it is in between', async () => {
  // A longer lease than FAST: this test runs a whole bot, and on a busy CI machine 800 ms left too little room to renew.
  const w = await pair({ ...FAST, ttlMs: 3000 });
  const b2 = await anotherBot(w, 'b');
  const { stopSandbox } = w.api;
  const [box] = [...w.api.sandboxes.values()];
  w.api.stopSandbox = async () => { box.status = 'stopping'; throw new Error('timed out'); };
  await assert.rejects(w.web.addBot(w.userId, b2), /timed out/);
  w.api.stopSandbox = stopSandbox;
  const before = changes(w).length;
  const at = Date.now();
  await assert.rejects(w.worker.runBot(w.userId, w.botId, up), UnresolvedRunError);
  assert.ok(Date.now() - at > 1000, 'the grace comes first');
  assert.equal(changes(w).length, before);
  assert.equal(w.bots(), 0);
  box.status = 'stopped';
  assert.equal((await w.worker.runBot(w.userId, w.botId, up)).result.status, 'succeeded');
});

test('a change Archil refused holds nobody up', async () => {
  const w = await pair();
  const { stopSandbox } = w.api;
  w.api.stopSandbox = async () => { throw Object.assign(new Error('conflict'), { status: 409 }); };
  const b2 = await anotherBot(w, 'b');
  await assert.rejects(w.web.addBot(w.userId, b2), /conflict/);
  w.api.stopSandbox = stopSandbox;
  const at = Date.now();
  await w.worker.addBot(w.userId, b2);
  assert.ok(Date.now() - at < 1000);
});

for (const what of ['lock', 'claim']) {
  test(`a bot isn't started when the ${what} is lost just before`, async () => {
    const w = await pair();
    const { query } = db;
    db.query = async (sql, ...a) => { const r = await query.call(db, sql, ...a); if (what === 'lock' && /INSERT INTO run_launches/.test(sql)) w.first.dead = true; return r; };
    const claim = async () => { if (what === 'claim') throw new Error('not yours any more'); };
    try { await assert.rejects(w.web.runBot(w.userId, w.botId, { ...up, claim }), what === 'lock' ? /lost the lock/ : /not yours/); } finally { db.query = query; }
    assert.equal(w.bots(), 0);
    assert.deepEqual(await createPgStore(db).listLaunches(w.userId), []);
  });
}

test('two processes that both find the sandbox paused wake it once', async () => {
  const w = await pair();
  await w.web.pauseUser(w.userId);
  const out = await Promise.all([w.web.runBot(w.userId, w.botId, up), w.worker.runBot(w.userId, w.botId, up)]);
  assert.deepEqual(out.map((o) => o.result.status), ['succeeded', 'succeeded']);
  assert.equal(changes(w).filter((m) => m === 'resumeSandbox').length, 1);
});

test('a claim that runs out while the paused sandbox is looked up does not wake it; another run with a good one still does', async () => {
  const gone = new Error('not yours any more');
  for (const others of ['none', 'joins', 'was first']) {
    const w = await pair();
    const other = others === 'none' ? null : (await db.query("INSERT INTO bots (user_id, name) VALUES ($1, 'other') RETURNING id", [w.userId])).rows[0].id;
    if (other) await w.web.addBot(w.userId, other);
    await w.web.pauseUser(w.userId);
    const resumes = () => changes(w).filter((m) => m === 'resumeSandbox').length;
    const was = resumes();
    let lost = false;
    let looked;
    const { getSandbox } = w.api;
    let n = 0;
    // The lookup right before the change is the second one of a wake.
    w.api.getSandbox = async (...a) => { if (++n === 2) await new Promise((r) => { looked = r; }); return getSandbox(...a); };
    const mine = { ...up, claim: async () => { if (lost) throw gone; } };
    const good = () => w.web.runBot(w.userId, other, { ...up, claim: async () => {} });
    const first = others === 'was first' ? good() : w.web.runBot(w.userId, w.botId, mine);
    first.catch(() => {});
    await until(() => looked);
    const second = others === 'joins' ? good() : others === 'was first' ? w.web.runBot(w.userId, w.botId, mine) : null;
    second?.catch(() => {});
    await sleep(50);
    lost = true;
    looked();
    const [bad, ok] = others === 'was first' ? [second, first] : [first, second];
    await assert.rejects(bad, gone);
    if (ok) assert.equal((await ok).result.status, 'succeeded');
    assert.equal(resumes() - was, ok ? 1 : 0, others);
  }
});

test('approvedOnly: a run is refused in a sandbox whose image has not passed the gate', async () => {
  const w = await pair();
  await db.query("UPDATE users SET sandbox_image_id = 'older' WHERE id = $1", [w.userId]);
  await assert.rejects(w.worker.runBot(w.userId, w.botId, { ...up, approvedOnly: true }), /hasn't passed the gate/);
  assert.equal(w.bots(), 0);
});

test('a claim that runs out while the lock is being marked: the sandbox is not woken', async () => {
  const userId = await newUser();
  const bot = (await db.query("INSERT INTO bots (user_id, name) VALUES ($1, 'a') RETURNING id", [userId])).rows[0].id;
  const archil = createFakeArchil();
  const { imageId } = await archil.buildImage({ dockerfile: 'FROM x' });
  let marks = -1;
  let mine = true;
  const slow = { query: async (sql, ...x) => {
    const r = await db.query(sql, ...x);
    if (/SET busy_id = \$2/.test(sql) && marks >= 0 && ++marks === 2) mine = false; // the mark right before the request
    return r;
  } };
  const p = createProvisioner({ api: archil, store: createPgStore(db), locks: createPgLocks(slow, FAST), imageId, approvedImageId: imageId, settle: { waitMs: 40, retryMs: 5, callMs: 20 } });
  await p.provisionUser(userId);
  await p.addBot(userId, bot);
  await p.pauseUser(userId);
  marks = 0;
  const gone = new Error('claim lost');
  await assert.rejects(p.runBot(userId, bot, { event: { text: 'x' }, claim: async () => { if (!mine) throw gone; } }), gone);
  assert.equal(marks, 2);
  assert.equal([...archil.sandboxes.values()][0].status, 'paused');
});

test('a claim that ran out: the sandbox is not woken, and the next change of several is not made', async () => {
  for (const locks of [createLocalLocks(), createPgLocks(db, FAST)]) {
    const userId = (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    const [a, b] = await Promise.all(['a', 'b'].map(async (n) => (await db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [userId, n])).rows[0].id));
    const archil = createFakeArchil({ onRun: async () => ({ stdout: `${JSON.stringify({ type: 'result', status: 'succeeded' })}\n` }) });
    const { imageId } = await archil.buildImage({ dockerfile: 'FROM x' });
    const p = createProvisioner({ api: archil, store: createPgStore(db), locks, imageId, approvedImageId: imageId, settle: { waitMs: 40, retryMs: 5, callMs: 20 } });
    await p.provisionUser(userId);
    await p.addBot(userId, a);
    await p.pauseUser(userId);
    const box = () => [...archil.sandboxes.values()][0].status;
    const gone = new Error('claim lost');
    await assert.rejects(p.runBot(userId, a, { event: { text: 'x' }, claim: async () => { throw gone; } }), gone);
    assert.equal(box(), 'paused');

    const { stopSandbox } = archil;
    let mine = true;
    archil.stopSandbox = async (...x) => { const r = await stopSandbox(...x); mine = false; return r; };
    await assert.rejects(p.addBot(userId, b, { claim: async () => { if (!mine) throw gone; } }), gone);
    archil.stopSandbox = stopSandbox;
    assert.equal(box(), 'stopped', 'not started by the old attempt');
    const at = Date.now();
    await p.addBot(userId, b, { claim: async () => {} });
    assert.equal(box(), 'running');
    assert.ok(Date.now() - at < 1000, 'and the next attempt needn\'t wait');
    assert.equal((await p.runBot(userId, b, { event: { text: 'x' } })).result.status, 'succeeded');
  }
});
