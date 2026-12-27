// What is said on archie's own page: which program may write what, and whose it is.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrateUp, PAGE_CHAT, pageChatSql } from '../src/index.js';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

test('the page says something and never changes it, the other two answer and change only what a message says; it goes with the bot and the account', async () => {
  assert.equal(readFileSync(new URL('../migrations/0055_page_messages.up.sql', import.meta.url), 'utf8'), pageChatSql());
  const denied = { code: '42501' };
  const [web, worker, gateway] = ['web', 'worker', 'gateway'].map((role) => asService(db, role));
  const person = async () => {
    const { rows: [{ id: user }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const { rows: [{ id: bot }] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'a', 'x') RETURNING id", [user]);
    return { user, bot };
  };
  const { user, bot } = await person();
  const add = async (who, o = {}) => (await who.query('INSERT INTO page_messages (user_id, bot_id, mine, text) VALUES ($1, $2, $3, $4) RETURNING id', [user, 'bot' in o ? o.bot : bot, o.mine ?? false, o.text ?? 'hi'])).rows[0].id;
  const said = await add(web, { mine: true });
  const press = "INSERT INTO page_inbox (message_id, action) VALUES ($1, 'a')";
  await web.query(press, [said]);
  for (const other of [worker, gateway]) {
    const id = await add(other);
    await other.query("UPDATE page_messages SET text = 'x', buttons = '[]', changed_at = now() WHERE id = $1 AND user_id = $2", [id, user]);
    for (const fixed of ['mine = true', 'user_id = user_id', 'bot_id = NULL', 'created_at = now()']) await assert.rejects(other.query(`UPDATE page_messages SET ${fixed}`), denied, fixed);
    await assert.rejects(other.query(press, [said]), denied, 'only the page can say that the owner said or pressed something');
  }
  await assert.rejects(gateway.query('DELETE FROM page_messages'), denied, 'only the page, and the worker with a bot that is deleted');
  await worker.query('DELETE FROM page_messages WHERE bot_id = $1 AND NOT mine', [bot]);
  await assert.rejects(web.query("UPDATE page_messages SET text = 'x'"), denied);
  for (const sql of ['DELETE FROM page_inbox', 'UPDATE page_inbox SET taken_at = now()']) await assert.rejects(web.query(sql), denied, sql);
  await assert.rejects(worker.query('SELECT 1 FROM page_inbox'), denied);
  await assert.rejects(gateway.query("UPDATE page_inbox SET action = 'b'"), denied);
  await assert.rejects(gateway.query('SELECT buttons FROM page_messages'), denied);
  assert.equal((await gateway.query('SELECT m.text, i.action FROM page_inbox i JOIN page_messages m ON m.id = i.message_id FOR UPDATE OF i')).rows.length, 1);
  await gateway.query('UPDATE page_inbox SET taken_at = now()');

  const other = await person();
  await assert.rejects(add(db, { bot: other.bot }), /violates foreign key/, 'a bot of somebody else');
  await assert.rejects(add(db, { text: 'x'.repeat(PAGE_CHAT.text + 1) }), /violates check/);
  await assert.rejects(db.query("UPDATE page_messages SET buttons = '{}'"), /violates check/);
  await add(db, { bot: null });
  const count = async (table) => (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  await db.query('DELETE FROM bots WHERE id = $1', [bot]);
  assert.deepEqual([await count('page_messages'), await count('page_inbox')], [1, 0]);
  await db.query('DELETE FROM users WHERE id = $1', [user]);
  assert.equal(await count('page_messages'), 0);
});
