import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../../packages/db/test/helpers.js';
import { createMachines } from '../src/machines.js';

test('with own apps off, or not proven to run apart, a saved app does nothing through the relay either', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const dir = await mkdtemp(join(tmpdir(), 'switch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const one = async (sql, args) => (await db.query(sql, args)).rows[0];
  const { id: sam } = await one("INSERT INTO users (display_name) VALUES ('Sam') RETURNING id");
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'USAM')", [sam]);
  const { id: bot } = await one("INSERT INTO bots (user_id, name) VALUES ($1, 'scout') RETURNING id", [sam]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '100', '101', 'App', 7)", [bot, sam]);
  const { id: tool } = await one("INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES ($1, 'mcp:discord', 'discord', 'https://discord.archie-look-up/', 'discord.archie-look-up', 'none', 'active') RETURNING id", [sam]);
  await db.query('INSERT INTO bot_connections (bot_id, connection_id, user_id, with_approval) VALUES ($1, $2, $3, true)', [bot, tool, sam]);
  const key = () => randomBytes(32).toString('base64');
  const base = { ARCHIE_RELAY: 'on', ARCHIE_VAULT_KEY: key(), ARCHIE_VAULT_FILE: join(dir, 'vault'), ARCHIE_DISCORD_KEY: key(), ARCHIE_DISCORD_FILE: join(dir, 'apps') };
  const config = { archil: {}, discord: {}, slack: {}, web: { origin: 'https://archie.example' }, allowed: ['slack:USAM'], toolsPeople: ['slack:USAM'] };
  t.mock.method(globalThis, 'fetch', async () => assert.fail('nothing leaves'));
  for (const [set, works] of [[{ ARCHIE_OWN_APPS: 'on', ARCHIE_ISOLATED: 'proven' }, true], [{ ARCHIE_ISOLATED: 'proven' }, false], [{ ARCHIE_OWN_APPS: 'off', ARCHIE_ISOLATED: 'proven' }, false], [{ ARCHIE_OWN_APPS: 'on' }, false]]) {
    const { grants, relay } = await createMachines({ config, env: { ...base, ...set }, db, log: () => {} });
    const run = await one("INSERT INTO runs (user_id, bot_id, trigger_kind, status, claim_id, lease_until) VALUES ($1, $2, 'message', 'running', gen_random_uuid(), now() + interval '1 hour') RETURNING id, claim_id", [sam, bot]);
    const grant = await grants.mint({ userId: sam, botId: bot, runId: run.id, connectionId: tool, claimId: run.claim_id });
    assert.ok(grant, 'the grant itself is good');
    const say = async (method, params) => (await relay.handle({ token: grant.token, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json;
    const list = await say('tools/list', {});
    assert.equal(Boolean(list.result?.tools?.length), works, JSON.stringify(set));
    if (!works) for (const name of ['look', 'act']) assert.ok((await say('tools/call', { name, arguments: { action: 'get_channel', fields: { channel_id: '100000000000000002' } } })).error, name);
    assert.equal((await db.query('SELECT 1 FROM tool_approvals')).rows.length, 0, 'and nobody is asked');
    relay.stop();
    await db.query("UPDATE runs SET status = 'succeeded' WHERE id = $1", [run.id]);
  }
});
