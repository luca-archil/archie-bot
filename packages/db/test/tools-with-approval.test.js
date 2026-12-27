// The tools that were off while only three went through the relay stay off when every tool can.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listMigrations, migrateDown, migrateUp } from '../src/index.js';
import { openTestDb } from './helpers.js';

test('0048 counts nothing that is on already as a yes given at the relay, and takes no tool from any bot', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0048').length });
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const bots = [];
    for (const name of ['scout', 'writer']) bots.push((await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, $2, 'x') RETURNING id", [user.id, name])).rows[0].id);
    const hosts = { linear: 'mcp.linear.app', github: 'api.githubcopilot.com', notion: 'mcp.notion.com', exa: 'mcp.exa.ai', mine: 'mcp.mine.dev', unused: 'mcp.unused.dev' };
    for (const [name, host] of Object.entries(hosts)) {
      const { rows: [c] } = await db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES ($1, 'mcp:' || $2, $2, 'https://' || $3, $3, 'none', 'active') RETURNING id", [user.id, name, host]);
      if (name !== 'unused') for (const bot of bots) await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id) VALUES ($1, $2, $3)', [user.id, bot, c.id]);
    }
    const on = async () => (await db.query('SELECT c.name, c.status, c.taken_off_at, (SELECT count(*)::int FROM bot_connections WHERE connection_id = c.id) AS bots FROM connections c ORDER BY c.name')).rows;
    const before = await on();
    await migrateUp(db);
    assert.deepEqual((await db.query('SELECT with_approval, count(*)::int AS n FROM bot_connections GROUP BY 1')).rows, [{ with_approval: false, n: 10 }]);
    assert.deepEqual(await on(), before);
    await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0048').length });
    assert.deepEqual(await on(), before);
  } finally { await db.close(); }
});
