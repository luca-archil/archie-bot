// Folders several bots work in: only bots of the same person can be in one, and only the page changes who is.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrateUp } from '../src/index.js';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

const denied = { code: '42501' };
const person = async () => (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
const bot = async (user, name) => (await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, $2, 'x') RETURNING id", [user, name])).rows[0].id;
const folder = async (who, user, name) => (await who.query('INSERT INTO shared_folders (user_id, name) VALUES ($1, $2) RETURNING id', [user, name])).rows[0].id;
const put = (who, f, b, user) => who.query('INSERT INTO shared_folder_bots (folder_id, bot_id, user_id) VALUES ($1, $2, $3)', [f, b, user]);

test('only bots of the person whose folder it is, only names that are safe in a path, and one of each name', async () => {
  const web = asService(db, 'web');
  const [a, b] = [await person(), await person()];
  const [mine, theirs] = [await bot(a, 'scout'), await bot(b, 'scout')];
  const f = await folder(web, a, 'plans');
  await put(web, f, mine, a);
  for (const user of [a, b]) await assert.rejects(put(web, f, theirs, user), { code: '23503' }, 'somebody else\'s bot');
  for (const name of ['', '..', 'a/b', 'A', '-a', 'a b', 'a\n', 'a'.repeat(31)]) await assert.rejects(folder(web, a, name), { code: '23514' }, JSON.stringify(name));
  await assert.rejects(folder(web, a, 'plans'), { code: '23505' });
  await web.query('UPDATE shared_folders SET deleted_at = now() WHERE id = $1', [f]);
  await folder(web, a, 'plans');
  await folder(web, b, 'plans');
  await db.query('DELETE FROM users WHERE id = $1', [a]);
  assert.equal((await db.query('SELECT 1 FROM shared_folder_bots WHERE user_id = $1 UNION ALL SELECT 1 FROM shared_folders WHERE user_id = $1', [a])).rows.length, 0);
});

test('the worker reads them and changes none; the gateway knows nothing of them; undoing it is refused while somebody has a disk', async () => {
  const [web, worker, gateway] = ['web', 'worker', 'gateway'].map((r) => asService(db, r));
  const a = await person();
  const f = await folder(web, a, 'notes');
  const b = await bot(a, 'minutes');
  await put(web, f, b, a);
  assert.equal((await worker.query('SELECT f.name FROM shared_folder_bots s JOIN shared_folders f ON f.id = s.folder_id WHERE s.bot_id = $1', [b])).rows[0].name, 'notes');
  await assert.rejects(put(worker, f, b, a), denied);
  await assert.rejects(worker.query('UPDATE shared_folders SET deleted_at = NULL'), denied);
  for (const t of ['shared_folders', 'shared_folder_bots']) await assert.rejects(gateway.query(`SELECT 1 FROM ${t}`), denied);
  await assert.rejects(gateway.query('SELECT shared_disk_id FROM users'), denied);
  await db.query("UPDATE users SET shared_disk_id = 'dsk-1' WHERE id = $1", [a]);
  await worker.query('UPDATE users SET shared_disk_id = NULL WHERE id = $1', [a]);
  await db.query("UPDATE users SET shared_disk_id = 'dsk-1' WHERE id = $1", [a]);
  const down = readFileSync(new URL('../migrations/0065_shared_folders.down.sql', import.meta.url), 'utf8');
  await assert.rejects(db.exec(down), /in use/);
});
