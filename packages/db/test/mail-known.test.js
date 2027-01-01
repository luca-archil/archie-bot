// Migration 0096: bots from before Allow cards went to more places get them too, where the database shows that no read of mail can have gone unnoticed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { knowsMailSql } from '../../connectors/src/relay/grants.js';
import { listMigrations, migrateDown, migrateUp } from '../src/index.js';
import { openTestDb } from './helpers.js';

const from = async (version) => (await listMigrations()).filter((m) => m.version >= version).length;
const GAP = "UPDATE schema_migrations SET applied_at = applied_at - $1::interval WHERE version <= $2";

for (const [what, gap, upTo, kept] of [
  ['in one update', null, null, false],
  ['in one slow update', '9 minutes', '0071', false],
  ['Gmail before its record', '11 minutes', '0075', true],
  ['the record before the one with folders', '11 minutes', '0076', true],
]) {
  test(`what is not known of a bot's mail is settled only where 0071 to 0077 came at once, and what is known stays: ${what}`, async (t) => {
    const db = await openTestDb();
    t.after(() => db.close());
    await migrateUp(db);
    await migrateDown(db, { steps: await from('0083') }); // as live is
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    const person = async () => (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
    const bot = async (user, name) => (await one('INSERT INTO bots (user_id, name, ready_at) VALUES ($1, $2, now()) RETURNING id', [user, name])).id;
    const run = async (user, b, more = {}) => (await one(`INSERT INTO runs (user_id, bot_id, trigger_kind, status, finished_at, had_mail, handed_from)
      VALUES ($1, $2, 'message', $3, CASE WHEN $3 = 'succeeded' THEN clock_timestamp() END, $4, $5) RETURNING id`, [user, b, more.status ?? 'succeeded', more.mail ?? false, more.from ?? null])).id;
    if (gap) await db.query(GAP, [gap, upTo]);
    const [a, other] = [await person(), await person()];
    const bots = {};
    for (const name of ['plain', 'going', 'mail-on', 'read-mail', 'handed']) bots[name] = await bot(a, name);
    bots['no-run'] = await bot(other, 'no-run');
    await run(a, bots.plain);
    await run(a, bots.going, { status: 'running' });
    await run(a, bots['mail-on']);
    const { id: gmail } = await one(`INSERT INTO connections (user_id, provider, name, url, host, auth, secret_ref, status) VALUES ($1, 'mcp:gmail', 'gmail', 'https://gmailmcp.googleapis.com/mcp/v1', 'gmailmcp.googleapis.com', 'sign_in', 'x', 'active') RETURNING id`, [a]);
    await db.query('INSERT INTO bot_connections (bot_id, connection_id, user_id) VALUES ($1, $2, $3)', [bots['mail-on'], gmail, a]);
    const read = await run(a, bots['read-mail'], { mail: true });
    await run(a, bots.handed, { from: read });
    // Somebody whose bots share a folder, one of them with a run that had mail.
    const third = await person();
    for (const name of ['folder-mail', 'folder']) bots[name] = await bot(third, name);
    await run(third, bots['folder-mail'], { mail: true });
    await run(third, bots.folder);
    await db.query("INSERT INTO shared_folders (user_id, name) VALUES ($1, 'notes')", [third]);

    const marked = async () => (await db.query('SELECT name FROM bots WHERE mail_unknown ORDER BY name')).rows.map((r) => r.name);
    const knows = async () => { const out = []; for (const [name, id] of Object.entries(bots)) if ((await one(`SELECT ${knowsMailSql({ userId: 'b.user_id', botId: 'b.id' })} AS yes FROM bots b WHERE b.id = $1`, [id])).yes) out.push(name); return out.sort(); };
    const ran = Object.keys(bots).filter((n) => n !== 'no-run').sort();
    const known = ['folder', 'folder-mail', 'handed', 'mail-on', 'read-mail'];
    await migrateUp(db);
    assert.deepEqual([await marked(), await knows()], kept ? [ran, ran] : [[], known]);
    await migrateDown(db, { steps: await from('0096') });
    assert.deepEqual([await marked(), await knows()], [ran, ran], 'undone: as 0085 left it');
    await migrateUp(db);
    assert.deepEqual([await marked(), await knows()], kept ? [ran, ran] : [[], known]);
  });
}
