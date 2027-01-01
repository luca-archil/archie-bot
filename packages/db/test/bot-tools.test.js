// A bot's tools for the form in chat (migration 0052), with the rights the gateway has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

test('the gateway sees the tools of the owner of a bot and which are on for it, never an address or where a key is; nothing for anybody else', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const gw = asService(db, 'gateway');
  const one = async (sql, args) => (await db.query(sql, args)).rows[0]?.id;
  const [sam, kim] = [await one('INSERT INTO users DEFAULT VALUES RETURNING id'), await one('INSERT INTO users DEFAULT VALUES RETURNING id')];
  const bot = (user, name) => one("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, $2, 'x', now()) RETURNING id", [user, name]);
  const [scout, writer] = [await bot(sam, 'scout'), await bot(sam, 'writer')];
  const OPEN = 'https://mcp.trivago.com/mcp';
  const tool = (name, url, auth, host = new URL(url).hostname) => one("INSERT INTO connections (user_id, provider, name, url, host, auth, status, secret_ref) VALUES ($1, 'mcp:' || $2, $2, $3, $4, $5, 'active', $6) RETURNING id", [sam, name, url, host, auth, auth === 'none' ? null : `ref-${name}`]);
  const ids = [await tool('keyed', 'https://keyed.example.com/some-long-path', 'key'), await tool('more', 'https://more.example.com/mcp?team=private-team', 'none'), await tool('open', OPEN, 'none')];
  await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES ($1, $2, $3, true), ($1, $2, $4, false)', [sam, scout, ids[0], ids[2]]);
  const seen = async (user, of) => (await gw.query('SELECT bot_tools($1, $2) AS x', [user, of])).rows[0].x?.map(({ gen, access, ...x }) => { assert.ok(gen > 0 && (access > 0) === x.on); return x; }) ?? null;
  const row = (i, name, o) => ({ id: ids[i], name, host: `${name}.example.com`, ready: null, extra: false, status: 'active', on: false, approved: false, ...o });
  assert.deepEqual(await seen(sam, scout), [row(0, 'keyed', { on: true, approved: true }), row(1, 'more', { extra: true }), row(2, 'open', { host: 'mcp.trivago.com', ready: 'trivago', on: true })]);
  assert.ok((await seen(sam, writer)).every((x) => !x.on && !x.approved));
  assert.doesNotMatch(JSON.stringify(await seen(sam, scout)), /some-long-path|private-team|ref-/);
  assert.equal(await seen(kim, scout), null);
  assert.deepEqual(await seen(kim, await bot(kim, 'scout')), []);
  for (const table of ['connections', 'bot_connections']) await assert.rejects(gw.query(`SELECT * FROM ${table}`), /permission denied/);
  await assert.rejects(asService(db, 'worker').query('SELECT bot_tools($1, $2)', [sam, scout]), /permission denied/);
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [writer]);
  assert.equal(await seen(sam, writer), null, 'a deleted bot');
  await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [sam]);
  assert.equal(await seen(sam, scout), null, 'an account being deleted');
});

test('what the form changes: all or none, for the owner of the bot, only as the form showed it, and only at addresses that stand in the database', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const gw = asService(db, 'gateway');
  const one = async (sql, args) => (await db.query(sql, args)).rows[0]?.id;
  const [sam, kim] = [await one('INSERT INTO users DEFAULT VALUES RETURNING id'), await one('INSERT INTO users DEFAULT VALUES RETURNING id')];
  const bot = (user) => one("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'scout', 'x', now()) RETURNING id", [user]);
  const [mine, theirs] = [await bot(sam), await bot(kim)];
  const tool = (user, name, path = '') => one("INSERT INTO connections (user_id, provider, name, url, host, auth, status, secret_ref) VALUES ($1, 'mcp:' || $2, $2, 'https://' || $2 || '.example.com/' || $3, $2 || '.example.com', 'key', 'active', 'r') RETURNING id", [user, name, path]);
  const [docs, extra, kims] = [await tool(sam, 'docs'), await tool(sam, 'extra', '?team=1'), await tool(kim, 'docs')];
  const now = async (id) => (await db.query('SELECT c.conn_gen::int AS gen, (SELECT access_gen::int FROM bot_connections WHERE bot_id = $2 AND connection_id = c.id) AS access FROM connections c WHERE id = $1', [id, mine])).rows[0];
  const change = async (id, on, o) => ({ id, on, ...await now(id), ...o });
  const set = async (changes, { user = sam, of = mine, relay = true } = {}) => (await gw.query('SELECT bot_tools_set($1, $2, $3, $4) AS x', [user, of, relay, JSON.stringify(changes)])).rows[0].x;
  const on = async () => (await db.query('SELECT c.name FROM bot_connections b JOIN connections c ON c.id = b.connection_id ORDER BY 1')).rows.map((r) => r.name);
  const refused = async (want, changes, o) => { const was = await on(); assert.equal(await set([{ add: 'weather' }, ...changes], o), want); assert.deepEqual(await on(), was); assert.equal((await db.query("SELECT 1 FROM connections WHERE name = 'weather'")).rows.length, 0); };
  await refused('changed', [await change(kims, true)]);
  await refused('gone', [], { user: kim });
  await refused('gone', [], { of: theirs });
  await refused('changed', [await change(docs, true, { gen: 999 })]);
  await refused('changed', [await change(docs, true, { access: 5 })]);
  await refused('changed', [await change(extra, true)]);
  await refused('changed', [{ add: 'https://docs.example.com/' }]);
  assert.equal(await set([await change(extra, true)], { relay: false }), 'done', 'without the relay an address may have more to it');
  assert.equal(await set([await change(docs, true), await change(extra, false)]), 'done');
  assert.deepEqual(await on(), ['docs']);
  // Room for 8, not counting archie's own look-ups.
  for (let i = 0; i < 6; i++) await tool(sam, `more${i}`);
  await refused('full', [{ add: 'trivago' }]);
  assert.equal(await set([{ add: 'weather' }, { add: 'books' }]), 'done');
  await db.query("DELETE FROM connections WHERE name = 'more0'");
  assert.equal(await set([{ add: 'trivago' }]), 'done');
  assert.equal(await set([{ add: 'weather' }]), 'changed', 'they have it');
  await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [sam]);
  assert.equal(await set([await change(docs, false)]), 'gone');
  for (const who of ['web', 'worker']) await assert.rejects(asService(db, who).query('SELECT bot_tools_set($1, $2, true, $3)', [sam, mine, '[]']), /permission denied/);
});

test('what a bot does with its own app is turned on only while that works, also if it goes away meanwhile; off needs no app', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const gw = asService(db, 'gateway');
  const one = async (sql, args) => (await db.query(sql, args)).rows[0]?.id;
  const sam = await one('INSERT INTO users DEFAULT VALUES RETURNING id');
  const bot = (name) => one("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, $2, 'x', now()) RETURNING id", [sam, name]);
  const [scout, other] = [await bot('scout'), await bot('other')];
  const app = (status, q = db) => q.query('UPDATE bot_discord_apps SET status = $2 WHERE bot_id = $1', [scout, status]);
  const set = async (changes, of = scout) => (await gw.query('SELECT bot_tools_set($1, $2, true, $3) AS x', [sam, of, JSON.stringify(changes)])).rows[0].x;
  const shown = async (of = scout) => (await gw.query('SELECT bot_tools($1, $2) AS x', [sam, of])).rows[0].x.find((x) => x.name === 'discord');
  const change = async (on, of) => { const { id, gen, access } = await shown(of); return { id, gen, access, on }; };
  assert.equal(await set([{ add: 'weather' }, { add: 'discord' }]), 'changed');
  assert.equal(await one('SELECT id FROM connections'), undefined, 'all or none');
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '1', '1', 'App', 1)", [scout, sam]);
  assert.equal(await set([{ add: 'slack' }]), 'changed', 'its app is in Discord');
  assert.equal(await set([{ add: 'discord' }], other), 'changed', "another bot's app");
  assert.equal(await set([{ add: 'discord' }]), 'done');
  assert.equal(await set([await change(true, other)], other), 'changed');
  await app('broken');
  assert.equal(await set([{ add: 'weather' }]), 'done', 'the other tools need none');
  assert.equal(await set([await change(false)]), 'done');
  assert.equal(await set([await change(true)]), 'changed');
  await app('ok');
  if (process.env.TEST_DATABASE_URL) { // two connections
    let over = false; let saving;
    const asked = [await change(true)];
    await db.transaction(async (tx) => {
      await app('disabled', tx);
      saving = set(asked).finally(() => { over = true; });
      await new Promise((r) => { setTimeout(r, 400); });
      assert.equal(over, false, 'it waits');
    });
    assert.equal(await saving, 'changed');
    assert.equal((await shown()).on, false);
    await app('ok');
  }
  assert.equal(await set([await change(true)]), 'done');
  for (const who of ['gateway', 'worker']) await assert.rejects(asService(db, who).query("SELECT bot_own_app_hold($1, $2, 'discord')", [sam, scout]), /permission denied/);
  const holds = async (user, of, service) => (await asService(db, 'web').query('SELECT bot_own_app_hold($1, $2, $3) AS x', [user, of, service])).rows[0].x;
  assert.deepEqual([await holds(sam, scout, 'discord'), await holds(sam, scout, 'slack'), await holds(sam, scout, 'other'), await holds(other, scout, 'discord')], [true, false, false, false]);
});
