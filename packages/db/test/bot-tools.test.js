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
  const OPEN = 'https://open.example.com/mcp';
  const tool = (name, url, auth, host = new URL(url).hostname) => one("INSERT INTO connections (user_id, provider, name, url, host, auth, status, secret_ref) VALUES ($1, 'mcp:' || $2, $2, $3, $4, $5, 'active', $6) RETURNING id", [sam, name, url, host, auth, auth === 'none' ? null : `ref-${name}`]);
  const ids = [await tool('keyed', 'https://keyed.example.com/some-long-path', 'key'), await tool('more', 'https://more.example.com/mcp?team=private-team', 'none'), await tool('open', OPEN, 'none')];
  await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES ($1, $2, $3, true), ($1, $2, $4, false)', [sam, scout, ids[0], ids[2]]);
  const seen = async (user, of) => (await gw.query('SELECT bot_tools($1, $2, $3) AS x', [user, of, [OPEN]])).rows[0].x;
  const row = (i, name, o) => ({ id: ids[i], name, host: `${name}.example.com`, ready: null, extra: false, auth: 'none', status: 'active', on: false, approved: false, ...o });
  assert.deepEqual(await seen(sam, scout), [row(0, 'keyed', { auth: 'key', on: true, approved: true }), row(1, 'more', { extra: true }), row(2, 'open', { ready: OPEN, on: true })]);
  assert.ok((await seen(sam, writer)).every((x) => !x.on && !x.approved));
  assert.doesNotMatch(JSON.stringify(await seen(sam, scout)), /some-long-path|private-team|ref-/);
  assert.equal(await seen(kim, scout), null);
  assert.deepEqual(await seen(kim, await bot(kim, 'scout')), []);
  for (const table of ['connections', 'bot_connections']) await assert.rejects(gw.query(`SELECT * FROM ${table}`), /permission denied/);
  await assert.rejects(asService(db, 'worker').query('SELECT bot_tools($1, $2, $3)', [sam, scout, []]), /permission denied/);
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [writer]);
  assert.equal(await seen(sam, writer), null, 'a deleted bot');
  await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [sam]);
  assert.equal(await seen(sam, scout), null, 'an account being deleted');
});
