// What is said on archie's own page: which program may write what, and whose it is.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { endPageCards, migrateUp, PAGE_CHAT, pageChatSql, sentPagesDownSql, sentPagesSql } from '../src/index.js';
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
    for (const fixed of ['mine = true', 'user_id = user_id', 'bot_id = NULL', 'created_at = now()', "look = '{}'"]) await assert.rejects(other.query(`UPDATE page_messages SET ${fixed}`), denied, fixed);
    await assert.rejects(other.query(press, [said]), denied, 'only the page can say that the owner said or pressed something');
  }
  await assert.rejects(gateway.query('DELETE FROM page_messages'), denied, 'only the page, and the worker with a bot that is deleted');
  await worker.query('DELETE FROM page_messages WHERE bot_id = $1 AND NOT mine', [bot]);
  await assert.rejects(web.query("UPDATE page_messages SET text = 'x'"), denied);
  for (const sql of ['DELETE FROM page_inbox', 'UPDATE page_inbox SET taken_at = now()']) await assert.rejects(web.query(sql), denied, sql);
  await assert.rejects(worker.query('SELECT 1 FROM page_inbox'), denied);
  for (const sql of ["UPDATE page_inbox SET action = 'b'", 'UPDATE page_inbox SET taken_at = NULL', 'SELECT action FROM page_inbox', 'SELECT message_id FROM page_inbox']) await assert.rejects(gateway.query(sql), denied, sql);

  // The gateway takes in what waits, and that is all it can read: no answer, no card and nothing said before.
  for (const sql of ['SELECT text FROM page_messages', 'SELECT buttons FROM page_messages', 'SELECT look FROM page_messages', 'SELECT bot_id FROM page_messages', 'SELECT * FROM page_messages', "SELECT id FROM page_messages WHERE text LIKE 'h%'",
    "UPDATE page_messages SET text = 'y' RETURNING text", "INSERT INTO page_messages (user_id, text) SELECT user_id, text FROM page_messages"]) await assert.rejects(gateway.query(sql), denied, sql);
  await db.query('DELETE FROM page_inbox');
  const take = async (who = gateway) => (await who.query('SELECT * FROM page_inbox_take()')).rows;
  const wait = async (message, action = null) => (await web.query('INSERT INTO page_inbox (message_id, action) VALUES ($1, $2) RETURNING id::text', [message, action])).rows[0].id;
  assert.deepEqual(await take(), []);
  const card = await add(worker, { text: 'Send "secret plans"?' });
  const buttons = (id, list) => worker.query('UPDATE page_messages SET buttons = $2 WHERE id = $1', [id, JSON.stringify(list)]);
  await buttons(card, [{ action: 'tool:ok:1', label: 'Allow' }, { action: 'tool:no:1', label: 'No' }]);
  const [asked, pressed, odd] = [await wait(said), await wait(card, 'tool:ok:1'), await wait(card)];
  const item = (id, message, o) => [{ id, message: String(message), action: null, late: false, user, bot, text: null, files: [], ...o }];
  assert.deepEqual(await take(), item(asked, said, { text: 'hi' }));
  assert.deepEqual(await take(), item(pressed, card, { action: 'tool:ok:1' }), 'a press comes without what the card says');
  assert.deepEqual(await take(), item(odd, card), 'and nothing but the owner\'s own words has its text');
  assert.deepEqual(await take(), [], 'each is being taken in');
  await db.query("UPDATE page_inbox SET taken_at = now() - interval '2 minutes', created_at = now() - interval '11 minutes' WHERE id = $1", [asked]);
  assert.deepEqual(await take(), item(asked, said, { text: 'hi', late: true }), 'again, after a gateway that was gone');
  await gateway.query('DELETE FROM page_inbox WHERE id = $1', [asked]);
  await buttons(card, []);
  await db.query('UPDATE page_inbox SET taken_at = NULL WHERE id = $1', [pressed]);
  assert.deepEqual(await take(), item(pressed, card), 'a press whose card has ended since counts for nothing');
  for (const other of [web, worker]) await assert.rejects(take(other), denied);

  await web.query('DELETE FROM page_messages WHERE id = $1', [card]);
  const old = [await add(worker, { text: 'waits' }), await add(worker, { text: 'open' }), await add(worker, { text: 'open too long' }), await add(worker, { text: 'old' }), await add(worker, { text: 'old, of archie', bot: null })];
  await wait(old[0], 'x');
  await assert.rejects(wait(old[0], 'y'), /page_inbox_press_idx/, 'pressed once at a time');
  await db.query(`UPDATE page_messages SET buttons = '[{}]', created_at = now() - CASE WHEN id = $2 THEN interval '31 days' ELSE interval '1 day' END WHERE id = ANY ($1)`, [[old[1], old[2]], old[2]]);
  await db.query('INSERT INTO page_messages (user_id, bot_id, text) SELECT $1, b, n::text FROM generate_series(1, $3::int) n, (VALUES ($2::uuid), (NULL)) v(b)', [user, bot, PAGE_CHAT.keep]);
  for (const who of [web, gateway]) await assert.rejects(who.query('SELECT page_messages_sweep()'), denied);
  await worker.query('SELECT page_messages_sweep()');
  assert.deepEqual((await db.query('SELECT text FROM page_messages WHERE id = ANY ($1) ORDER BY id', [old])).rows.map((r) => r.text), ['waits', 'open']);
  assert.deepEqual((await db.query('SELECT count(*)::int AS n FROM page_messages GROUP BY bot_id ORDER BY 1')).rows.map((r) => r.n), [PAGE_CHAT.keep, PAGE_CHAT.keep + 2]);
  await db.query('DELETE FROM page_messages');
  await wait(await add(web, { mine: true }));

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

test('a page sent along: only with what the owner said to a bot; nobody changes it, the gateway can’t see it, and its text goes after a week', async () => {
  for (const [way, sql] of [['up', sentPagesSql()], ['down', sentPagesDownSql()]]) assert.equal(readFileSync(new URL(`../migrations/0067_sent_pages.${way}.sql`, import.meta.url), 'utf8'), sql);
  const [web, worker, gateway] = ['web', 'worker', 'gateway'].map((role) => asService(db, role));
  const { rows: [{ id: user }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [{ id: bot }] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'a', 'x') RETURNING id", [user]);
  const add = async (page, mine = true, to = bot) => (await web.query("INSERT INTO page_messages (user_id, bot_id, mine, text, page) VALUES ($1, $2, $3, 'hi', $4) RETURNING id", [user, to, mine, JSON.stringify(page)])).rows[0].id;
  const page = { title: 't', url: 'https://x.example/', text: 'words' };
  for (const wrong of [[page, false], [page, true, null], [['x']], ['x']]) await assert.rejects(add(...wrong), { code: '23514' });
  const [old, fresh] = [await add(page), await add(page)];
  for (const who of [web, worker, gateway]) await assert.rejects(who.query("UPDATE page_messages SET page = '{}'"), { code: '42501' });
  await assert.rejects(gateway.query('SELECT page FROM page_messages'), { code: '42501' });
  await db.query("UPDATE page_messages SET created_at = now() - make_interval(days => $2, mins => 1) WHERE id = $1", [old, PAGE_CHAT.pageDays]);
  for (const who of [web, gateway]) await assert.rejects(who.query('SELECT page_texts_sweep()'), { code: '42501' });
  await worker.query('SELECT page_texts_sweep()');
  const left = async (id) => (await worker.query('SELECT page FROM page_messages WHERE id = $1', [id])).rows[0].page;
  assert.deepEqual([await left(old), await left(fresh)], [{ title: 't', url: 'https://x.example/' }, page]);
});

test('what a card shows in parts goes with its buttons, however it ends, and nobody can change it before', async () => {
  const { rows: [{ id: user }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const card = async () => (await db.query(`INSERT INTO page_messages (user_id, text, buttons, look) VALUES ($1, 'secret plan', '[{"action":"a","label":"b"}]', '{"title":"secret plan"}') RETURNING id`, [user])).rows[0].id;
  const kept = async (id) => (await db.query('SELECT look, page_messages::text AS whole FROM page_messages WHERE id = $1', [id])).rows[0];
  for (const role of ['worker', 'gateway']) {
    const id = await card();
    const who = asService(db, role);
    await who.query("UPDATE page_messages SET text = 'still open', changed_at = now() WHERE id = $1 AND user_id = $2", [id, user]);
    assert.deepEqual((await kept(id)).look, { title: 'secret plan' }, 'as long as it can be answered');
    await who.query("UPDATE page_messages SET text = 'Declined.', buttons = '[]', changed_at = now() WHERE id = $1 AND user_id = $2", [id, user]);
    assert.equal((await kept(id)).look, null, role);
    assert.doesNotMatch((await kept(id)).whole, /secret/);
  }
  const id = await card();
  await endPageCards(asService(db, 'worker'));
  assert.doesNotMatch((await kept(id)).whole, /secret/, 'also when the chat is turned off');
});

test('what is in a file is written by the page and read by the worker alone, and goes once nothing is to be done with its message', async () => {
  const denied = { code: '42501' };
  const [web, worker, gateway] = ['web', 'worker', 'gateway'].map((role) => asService(db, role));
  await db.query('DELETE FROM page_messages');
  const { rows: [{ id: user }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [{ id: bot }] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'a', 'x') RETURNING id", [user]);
  const send = async () => {
    const file = { id: randomUUID(), name: 'cat.png', type: 'image/png', size: 3 };
    const { rows: [{ id }] } = await web.query("INSERT INTO page_messages (user_id, bot_id, mine, text, files) VALUES ($1, $2, true, '', $3) RETURNING id::text", [user, bot, JSON.stringify([file])]);
    await web.query('INSERT INTO page_files (id, message_id, bytes) VALUES ($1, $2, $3)', [file.id, id, Buffer.from('CAT')]);
    await web.query('INSERT INTO page_inbox (message_id) VALUES ($1)', [id]);
    return { id, file };
  };
  const kept = async () => (await db.query('SELECT message_id::text AS id FROM page_files ORDER BY message_id')).rows.map((r) => r.id);
  const sweep = () => worker.query('SELECT page_files_sweep()');
  const first = await send();
  for (const who of [web, gateway]) {
    for (const sql of ['SELECT bytes FROM page_files', 'SELECT 1 FROM page_files', 'DELETE FROM page_files', "UPDATE page_files SET bytes = 'x'", 'SELECT page_files_sweep()']) await assert.rejects(who.query(sql), denied, sql);
  }
  await assert.rejects(gateway.query('SELECT files FROM page_messages'), denied);
  for (const who of [worker, gateway]) await assert.rejects(who.query('SELECT page_files_size()'), denied);
  assert.equal(Number((await web.query('SELECT page_files_size() AS n')).rows[0].n), 3, 'the page only learns how much there is');
  for (const who of [worker, gateway]) await assert.rejects(who.query('INSERT INTO page_files (id, message_id, bytes) VALUES ($1, $2, $3)', [randomUUID(), first.id, Buffer.from('x')]), denied);
  await assert.rejects(worker.query('DELETE FROM page_files'), denied);
  assert.equal(Buffer.from((await worker.query('SELECT bytes FROM page_files')).rows[0].bytes).toString(), 'CAT');

  await sweep();
  assert.deepEqual(await kept(), [first.id], 'it waits to be taken in');
  const { rows: [item] } = await gateway.query('SELECT * FROM page_inbox_take()');
  assert.deepEqual([item.text, item.files], ['', [first.file]]);
  const { rows: [run] } = await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to) VALUES ($1, $2, 'message', '{}', $3) RETURNING id", [user, bot, JSON.stringify({ surface: 'web', react: { messageId: first.id } })]);
  await gateway.query('DELETE FROM page_inbox WHERE id = $1', [item.id]);
  await db.query('INSERT INTO page_messages (user_id, bot_id, text) SELECT $1, $2, n::text FROM generate_series(1, $3::int) n', [user, bot, PAGE_CHAT.keep]);
  for (const status of ['queued', 'running']) {
    await db.query('UPDATE runs SET status = $2 WHERE id = $1', [run.id, status]);
    await worker.query('SELECT page_messages_sweep()'); // it is older than all that are kept
    await sweep();
    assert.deepEqual(await kept(), [first.id], status);
  }
  const second = await send();
  await db.query("UPDATE runs SET status = 'succeeded' WHERE id = $1", [run.id]);
  await sweep();
  assert.deepEqual(await kept(), [second.id], 'answered: only its own go');
  assert.deepEqual((await db.query('SELECT files FROM page_messages WHERE id = $1', [first.id])).rows[0].files, [first.file], 'the message still says what came with it');
  await worker.query('SELECT page_messages_sweep()');
  assert.equal((await db.query('SELECT 1 FROM page_messages WHERE id = $1', [first.id])).rows.length, 0, 'until it is too old itself');
  await db.query("UPDATE page_inbox SET created_at = now() - interval '16 minutes'");
  await sweep();
  assert.deepEqual(await kept(), [], 'nobody took it in, as with the chat switched off');
  const third = await send();
  await db.query("UPDATE runs SET status = 'running', reply_to = jsonb_set(reply_to, '{react,messageId}', to_jsonb($2::text)) WHERE id = $1", [run.id, third.id]);
  await db.query("UPDATE page_messages SET created_at = now() - interval '25 hours' WHERE id = $1", [third.id]);
  await sweep();
  assert.deepEqual(await kept(), [], 'after a day in any case, also when it still waits or is worked on');
  await send();
  await web.query('DELETE FROM page_messages');
  assert.deepEqual(await kept(), [], 'and with the message');
});

test('a press and the deleting of old messages: the one that is first wins, and no press is lost unseen', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const [web, worker] = ['web', 'worker'].map((role) => asService(db, role));
  const { rows: [{ id: user }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: old } = await db.query("INSERT INTO page_messages (user_id, text) VALUES ($1, 'first'), ($1, 'second') RETURNING id", [user]);
  await db.query('INSERT INTO page_messages (user_id, text) SELECT $1, n::text FROM generate_series(1, $2::int) n', [user, PAGE_CHAT.keep]);
  const press = "INSERT INTO page_inbox (message_id, action) VALUES ($1, 'a')";
  const left = async () => (await db.query('SELECT text FROM page_messages WHERE id = ANY ($1) ORDER BY id', [old.map((m) => m.id)])).rows.map((r) => r.text);
  await web.transaction(async (tx) => {
    await tx.query(press, [old[0].id]);
    await worker.query('SELECT page_messages_sweep()'); // doesn't wait for it
  });
  assert.deepEqual(await left(), ['first']);
  await worker.query('SELECT page_messages_sweep()');
  assert.deepEqual(await left(), ['first']);

  await db.query('DELETE FROM page_inbox');
  let late;
  await worker.transaction(async (tx) => {
    await tx.query('SELECT page_messages_sweep()');
    late = web.query(press, [old[0].id]).then(() => 'taken', (err) => err.code);
    await new Promise((r) => { setTimeout(r, 300); });
  });
  assert.equal(await late, '23503');
  assert.deepEqual(await left(), []);
});
