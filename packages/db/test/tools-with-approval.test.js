// The tools that were off while only three went through the relay stay off when every tool can.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateDown, migrateUp } from '../src/index.js';
import { openTestDb } from './helpers.js';

test('0048 turns off for every bot what the relay did not carry, keeps the rest, and leaves the tools connected', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    await migrateDown(db, { steps: 1 });
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const bots = [];
    for (const name of ['scout', 'writer']) bots.push((await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, $2, 'x') RETURNING id", [user.id, name])).rows[0].id);
    const hosts = { linear: 'mcp.linear.app', github: 'api.githubcopilot.com', notion: 'mcp.notion.com', exa: 'mcp.exa.ai', mine: 'mcp.mine.dev', unused: 'mcp.unused.dev' };
    for (const [name, host] of Object.entries(hosts)) {
      const { rows: [c] } = await db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES ($1, 'mcp:' || $2, $2, 'https://' || $3, $3, 'none', 'active') RETURNING id", [user.id, name, host]);
      if (name !== 'unused') for (const bot of bots) await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id) VALUES ($1, $2, $3)', [user.id, bot, c.id]);
    }
    const seen = async () => (await db.query('SELECT c.name, c.status, c.taken_off_at IS NOT NULL AS taken, (SELECT count(*)::int FROM bot_connections WHERE connection_id = c.id) AS bots FROM connections c ORDER BY c.name')).rows.map((r) => [r.name, r.status, r.taken, r.bots]);
    await migrateUp(db);
    const after = [['exa', 'active', true, 0], ['github', 'active', false, 2], ['linear', 'active', false, 2], ['mine', 'active', true, 0], ['notion', 'active', false, 2], ['unused', 'active', false, 0]];
    assert.deepEqual(await seen(), after);
    await migrateDown(db, { steps: 1 });
    assert.deepEqual(await seen(), after, 'and back changes nothing');
  } finally { await db.close(); }
});
