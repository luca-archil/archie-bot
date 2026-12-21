// Step B acceptance tests for the manager, written from the interface note and the design (sections 3 to 5), not from Builder's
// tests: they ask what an outsider cares about across a whole life, a secret that leaks nowhere and a bot that touches only its own app.
// They skip until manager.js, fake-admin.js and oauth-state.js land. SLACK_MANAGED_ROOT can point them at another checkout.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { load, root } from './support.js';

const a = await load('manager'); const b = await load('fake-admin'); const c = await load('oauth-state'); const d = await load('manifest');
const skip = a.skip || b.skip || c.skip || d.skip;
const at = (rel) => import(pathToFileURL(join(root, rel)).href);
const { migrateUp } = skip ? {} : await at('packages/db/src/index.js');
const { openTestDb } = skip ? {} : await at('packages/db/test/helpers.js');
const { createManager } = a.mod; const { createFakeAdmin } = b.mod; const { issueState } = c.mod;
const { buildManifest, manifestArtifact, MANIFEST_TEMPLATE_VERSION } = d.mod;

const WS = 'T0DEV01'; const MGR = 'A0MGR01'; let n = 0;

async function world() {
  const raw = await openTestDb(); await migrateUp(raw);
  await raw.query('UPDATE slack_managed_settings SET value = 100 WHERE key = $1', ['max_open_slots']);
  const as = (role) => ({ query: (sql, params) => new Promise((resolve, reject) => {
    raw.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${role}`); return tx.query(sql, params); }).then(resolve, reject);
  }) });
  const w = { raw, admin: as('slack_managed_admin'), mgr: as('slack_managed_manager'), fake: createFakeAdmin({ workspaceId: WS }), stored: [], installs: [], logs: [], close: () => raw.close() };
  w.manager = createManager({
    db: w.mgr, admin: w.fake.admin, environment: 'dev', workspaceId: WS, managerAppId: MGR, log: (...x) => w.logs.push(x),
    storeCredentials: async (x) => { w.stored.push(x); }, storeInstall: async (x) => { w.installs.push(x); }, commitInstall: async () => {}, discardInstall: async () => {},
    botToken: async (childId) => w.installs.findLast((i) => i.childId === childId)?.botToken ?? null,
    credentials: async (childId) => { const x = w.stored.find((q) => q.childId === childId); return x ? { clientId: x.credentials.clientId, clientSecret: x.credentials.clientSecret } : null; },
  });
  w.child = async (id) => (await raw.query('SELECT * FROM slack_managed_children WHERE id = $1', [id])).rows[0];
  w.bot = async () => {
    const owner = (await raw.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    const bot = (await raw.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [owner, `qabot${++n}`])).rows[0].id;
    return { owner, bot, route: `q${String(n).padStart(2, '0')}${'y'.repeat(24)}`, name: `Helper q${n}` };
  };
  w.request = async (bot, action) => {
    const manifest = buildManifest({ persona: { name: bot.name, description: 'Answers questions' }, routeHost: 'archie.example.com', routeId: bot.route, revision: 1 });
    const artifact = manifestArtifact(manifest, { revision: 1, templateVersion: MANIFEST_TEMPLATE_VERSION });
    const id = (await w.admin.query('SELECT slack_managed_request_intent($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS id',
      [bot.owner, bot.bot, 'dev', WS, MGR, action, bot.route, `key${bot.route}${action}`, artifact, null, bot.owner])).rows[0].id;
    await w.admin.query('SELECT slack_managed_approve($1, $2, 600)', [id, 'U0ADMIN1']);
    return id;
  };
  w.live = async (bot) => { // create, install, activate; returns the child id
    await w.request(bot, 'create');
    const made = await w.manager.runOnce();
    const childId = made.outcome.childId;
    await w.request(bot, 'request_install');
    await w.manager.runOnce();
    const intent = await w.request(bot, 'request_install'); // the install this link is for: the state is tied to this approval
    const approvalId = (await raw.query('SELECT id FROM slack_managed_approvals WHERE intent_id = $1', [intent])).rows[0].id;
    const state = await issueState({ db: w.admin, childId, approvalId });
    const appId = (await w.child(childId)).app_id;
    const done = await w.manager.verifyInstall({ childId, state, code: w.fake.code(appId) });
    assert.deepEqual(done, { ok: true, state: 'active', live: true });
    return childId;
  };
  return w;
}

describe('slack managed: manager, whole life', { skip }, () => {
  test('no secret, token or client secret appears in any log line or recorded request, from create to retire', async () => {
    const w = await world();
    try {
      const bot = await w.bot();
      const childId = await w.live(bot);
      const secrets = [...w.stored.flatMap((s) => [s.credentials.clientSecret, s.credentials.signingSecret]), ...w.installs.map((i) => i.botToken)].filter(Boolean);
      assert.ok(secrets.length >= 3, 'the test saw a client secret, a signing secret and a bot token');
      await w.request(bot, 'retire'); while ((await w.manager.runOnce()).handled) { await w.request(bot, 'retire').catch(() => {}); }
      const text = [inspect(w.logs, { depth: 8 }), JSON.stringify(w.fake.requests), inspect(w.fake.requests, { depth: 8 })].join('\n');
      for (const secret of secrets) assert.ok(!text.includes(secret), 'a secret appears in a log line or a recorded request');
      assert.ok(childId);
    } finally { await w.close(); }
  });

  test('an approved create for one bot makes exactly its own app, and a second bot is not touched', async () => {
    const w = await world();
    try {
      const one = await w.bot(); const two = await w.bot();
      await w.request(one, 'create');
      await w.manager.runOnce();
      assert.equal(w.fake.apps.size, 1);
      const [app] = [...w.fake.apps.values()];
      assert.ok(JSON.stringify(app.manifest).includes(one.route) && !JSON.stringify(app.manifest).includes(two.route));
      assert.equal((await w.raw.query('SELECT count(*)::int AS n FROM slack_managed_children WHERE bot_id = $1', [two.bot])).rows[0].n, 0);
    } finally { await w.close(); }
  });

  test('retiring one bot deletes its own app and leaves another bot active', async () => {
    const w = await world();
    try {
      const one = await w.bot(); const two = await w.bot();
      const first = await w.live(one); const second = await w.live(two);
      await w.request(one, 'retire');
      for (let i = 0; i < 6; i++) { if (!(await w.manager.runOnce()).handled) break; await w.request(one, 'retire').catch(() => {}); }
      assert.equal((await w.child(second)).state, 'active');
      const alive = [...w.fake.apps.values()].filter((x) => !x.deleted);
      assert.equal(alive.length, 1, 'only the other bot app is left');
      assert.ok(first);
    } finally { await w.close(); }
  });

  test('with nothing approved, runOnce does nothing and sends nothing', async () => {
    const w = await world();
    try {
      assert.deepEqual(await w.manager.runOnce(), { handled: 0, outcome: null });
      assert.equal(w.fake.requests.length, 0);
    } finally { await w.close(); }
  });
});
