// Slack managed apps, step B: the admin client, the manager and the install state, against the fake admin API and a real
// (PGlite or TEST_DATABASE_URL) database, each statement run as the role that owns that work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { createAdminClient } from '../src/managed/admin-client.js';
import { createFakeAdmin } from '../src/managed/fake-admin.js';
import { createManager } from '../src/managed/manager.js';
import { issueState, consumeState } from '../src/managed/oauth-state.js';
import { buildManifest, manifestArtifact, MANIFEST_TEMPLATE_VERSION } from '../src/managed/manifest.js';

const WS = 'T0DEV01';
const MGR = 'A0MGR01';
let n = 0;

async function world() {
  const raw = await openTestDb();
  await migrateUp(raw);
  await raw.query('UPDATE slack_managed_settings SET value = 100 WHERE key = $1', ['max_open_slots']);
  const as = (role) => ({ query: (sql, params) => new Promise((resolve, reject) => {
    raw.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${role}`); return tx.query(sql, params); }).then(resolve, reject);
  }) });
  const w = { raw, admin: as('slack_managed_admin'), mgr: as('slack_managed_manager'), fake: createFakeAdmin({ workspaceId: WS }), stored: [], installs: [], close: () => raw.close() };
  w.manager = createManager({
    db: w.mgr, admin: w.fake.admin, environment: 'dev', workspaceId: WS, managerAppId: MGR, log: () => {},
    storeCredentials: async (x) => { w.stored.push(x); },
    storeInstall: async (x) => { w.installs.push(x); },
    botToken: async () => 'xoxb-fake-for-revoke',
  });
  w.child = async (id) => (await raw.query('SELECT * FROM slack_managed_children WHERE id = $1', [id])).rows[0];
  w.bot = async () => {
    const owner = (await raw.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    const bot = (await raw.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [owner, `bot${++n}`])).rows[0].id;
    return { owner, bot, route: `r${String(n).padStart(2, '0')}${'x'.repeat(24)}`, name: `Helper ${String.fromCharCode(96 + (n % 26 || 26))}${n}` };
  };
  // an owner's request and a Slack admin's approval of exactly it; returns the intent id
  w.request = async (b, action, over = {}) => {
    const manifest = buildManifest({ persona: { name: over.name ?? b.name, description: 'Answers questions' }, routeHost: 'archie.example.com', routeId: b.route, revision: over.revision ?? 1 });
    const artifact = manifestArtifact(manifest, { revision: over.revision ?? 1, templateVersion: MANIFEST_TEMPLATE_VERSION });
    const id = (await w.admin.query('SELECT slack_managed_request_intent($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS id',
      [b.owner, b.bot, 'dev', WS, MGR, action, b.route, `key${b.route}`, artifact, null, b.owner])).rows[0].id;
    await w.admin.query('SELECT slack_managed_approve($1, $2, 600)', [id, over.approver ?? 'U0ADMIN1']);
    return id;
  };
  w.created = async () => { // a child in awaiting_install_approval
    const b = await w.bot();
    await w.request(b, 'create');
    const r = await w.manager.runOnce();
    assert.equal(r.outcome.result, 'done');
    return { ...b, childId: r.outcome.childId };
  };
  w.verifying = async (over) => { // a child waiting for its install, with an approval for it and a state to put in the link
    const b = await w.created();
    await w.request(b, 'request_install');
    assert.equal((await w.manager.runOnce()).outcome.state, 'verifying_install');
    const state = await issueState({ db: w.admin, childId: b.childId });
    await w.request(b, 'request_install', over);
    const appId = (await w.child(b.childId)).app_id;
    return { ...b, state, appId };
  };
  w.exchange = async (b) => {
    const s = w.fake.secretsOf(b.appId);
    return createAdminClient({ fetch: w.fake.fetch }).exchangeCode({ clientId: s.clientId, clientSecret: s.clientSecret, code: w.fake.code(b.appId) });
  };
  return w;
}

test('the admin client: fixed host, no redirects, named outcomes, secrets out of sight', async () => {
  const fake = createFakeAdmin();
  const client = createAdminClient({ fetch: fake.fetch, token: fake.configToken });
  const manifest = buildManifest({ persona: { name: 'Helper', description: 'Answers questions' }, routeHost: 'archie.example.com', routeId: 'r'.repeat(26), revision: 1 });
  const made = await client.createApp({ manifest });
  assert.match(made.appId, /^A0FAKE/);
  assert.deepEqual(Object.keys(made).sort(), ['appId', 'oauthAuthorizeUrl']); // credentials are not enumerable
  assert.ok(!JSON.stringify(made).includes(made.credentials.clientSecret) && !String(made.credentials.signingSecret).includes('[object'));
  assert.ok(made.credentials.clientSecret);
  assert.deepEqual(fake.requests.map((r) => [r.method, r.hasAuth]), [['apps.manifest.create', true]]);
  assert.ok(!JSON.stringify(fake.requests).includes(made.credentials.clientSecret));
  const outcome = async (script, call) => { fake.script(script); return call().catch((e) => e); };
  const create = () => client.createApp({ manifest: { ...manifest, display_information: { name: `Other${++n}`, description: 'x' } } });
  const refused = await outcome({ slack: 'name_taken' }, create);
  assert.deepEqual([refused.refused, refused.unknown, refused.code], [true, undefined, 'name_taken']);
  const slow = await outcome({ status: 429, retryAfter: 9999 }, create);
  assert.deepEqual([slow.refused, slow.retryAfter], [true, 30]);
  for (const [script, code] of [['timeout', 'timeout'], ['lost', 'network'], [{ redirect: 'https://evil.example' }, 'redirect'], [{ status: 502 }, 'server_error']]) {
    const e = await outcome(script, create);
    assert.deepEqual([e.unknown, e.refused, e.code], [true, undefined, code], code);
  }
  assert.ok(fake.requests.every((r) => r.path.startsWith('/api/')));
  assert.throws(() => createAdminClient({}), /fetch is required/);
  await assert.rejects(createAdminClient({ fetch: fake.fetch }).deleteApp({ appId: 'A0FAKE01' }), /no configuration token/);
  assert.equal((await client.setIcon({}).catch((e) => e)).code, 'icon_unsupported');
  assert.equal((await client.findApp({}).catch((e) => e)).unknown, true); // never proves anything on the real API
});

test('a create is made once: the same approval is spent once, and its secrets go to the store', async () => {
  const w = await world();
  try {
    const b = await w.bot();
    await w.request(b, 'create');
    const [x, y] = await Promise.all([w.manager.runOnce(), w.manager.runOnce()]);
    assert.equal(x.handled + y.handled, 1);
    assert.equal(w.fake.requests.filter((r) => r.method === 'apps.manifest.create').length, 1);
    assert.equal(w.stored.length, 1);
    assert.match(w.stored[0].credentials.clientSecret, /./);
    assert.equal((await w.manager.runOnce()).handled, 0);
    const c = await w.raw.query('SELECT state, app_id, pending_op FROM slack_managed_children');
    assert.deepEqual([c.rows[0].state, c.rows[0].app_id !== null, c.rows[0].pending_op], ['awaiting_install_approval', true, null]);
  } finally { await w.close(); }
});

test('a lost reply is never repeated: create_unknown, then a lookup settles it', async () => {
  const w = await world();
  try {
    const b = await w.bot();
    await w.request(b, 'create');
    w.fake.script('ok', 'timeout'); // validate fine; the create happens but its answer is lost
    const r = await w.manager.runOnce();
    assert.deepEqual([r.outcome.result, r.outcome.state], ['unknown', 'create_unknown']);
    assert.equal((await w.manager.runOnce()).handled, 0);
    assert.equal(w.fake.requests.filter((q) => q.method === 'apps.manifest.create').length, 1);
    assert.equal(await w.manager.reconcile(r.outcome.childId), 'found');
    assert.equal((await w.child(r.outcome.childId)).state, 'awaiting_install_approval');
    // nothing happened this time: proven absent, retired, slot freed
    const c = await w.bot();
    await w.request(c, 'create');
    w.fake.script('ok', 'lost');
    const l = await w.manager.runOnce();
    assert.equal(l.outcome.state, 'create_unknown');
    assert.equal(await w.manager.reconcile(l.outcome.childId), 'absent');
    assert.equal((await w.child(l.outcome.childId)).state, 'retired');
    assert.equal((await w.raw.query('SELECT released_at FROM slack_managed_slots WHERE child_id = $1', [l.outcome.childId])).rows[0].released_at !== null, true);
  } finally { await w.close(); }
});

test('a refused create is recorded and goes to create_unknown; an invalid manifest sends nothing', async () => {
  const w = await world();
  try {
    const a = await w.bot();
    await w.request(a, 'create');
    w.fake.script('ok', { slack: 'name_taken' });
    const r = await w.manager.runOnce();
    assert.deepEqual([r.outcome.result, r.outcome.reason, r.outcome.state], ['refused', 'name_taken', 'create_unknown']);
    const b = await w.bot();
    await w.request(b, 'create');
    w.fake.script({ slack: 'invalid_manifest' });
    const v = await w.manager.runOnce();
    assert.deepEqual([v.outcome.result, v.outcome.state], ['refused', 'creating']);
    assert.equal(w.fake.requests.filter((q) => q.method === 'apps.manifest.create').length, 1); // only the first one reached the create
  } finally { await w.close(); }
});

test('an artifact that is not the approved one is refused before anything is spent or sent', async () => {
  const w = await world();
  try {
    const b = await w.bot();
    await w.request(b, 'create');
    const tampered = createManager({
      db: { query: async (sql, p) => { const r = await w.mgr.query(sql, p); return { rows: r.rows.map((x) => (x.artifact ? { ...x, artifact: `${x.artifact} ` } : x)) }; } },
      admin: w.fake.admin, environment: 'dev', workspaceId: WS, managerAppId: MGR, storeCredentials: async () => {},
    });
    const r = await tampered.runOnce();
    assert.deepEqual([r.outcome.result, r.outcome.reason], ['refused', 'digest_mismatch']);
    assert.equal(w.fake.requests.length, 0);
    assert.equal((await w.raw.query('SELECT count(*)::int AS n FROM slack_managed_consumptions')).rows[0].n, 0);
    assert.equal((await tampered.runOnce()).handled, 0); // not tried again by this process
    assert.equal((await w.manager.runOnce()).outcome.result, 'done'); // the real one still can
  } finally { await w.close(); }
});

test('an update changes the app and keeps the child where it is', async () => {
  const w = await world();
  try {
    const b = await w.created();
    await w.request(b, 'update', { revision: 2, name: `${b.name}x` });
    const r = await w.manager.runOnce();
    assert.deepEqual([r.outcome.result, r.outcome.state], ['done', 'awaiting_install_approval']);
    assert.equal((await w.child(b.childId)).manifest_revision, 2);
    assert.equal(w.fake.requests.at(-1).method, 'apps.manifest.update');
  } finally { await w.close(); }
});

test('the install: only exactly the approved one activates, and a state is used once', async () => {
  const w = await world();
  try {
    const b = await w.verifying();
    const oauth = await w.exchange(b);
    assert.ok(!JSON.stringify(oauth).includes('xoxb'));
    const bad = await w.manager.verifyInstall({ childId: b.childId, oauth: { ...oauth, teamId: 'T0OTHER' }, state: b.state });
    assert.deepEqual(bad, { ok: false, reason: 'wrong_workspace' });
    // the state was spent by that attempt: a replay is refused, not retried
    assert.deepEqual(await w.manager.verifyInstall({ childId: b.childId, oauth, state: b.state }), { ok: false, reason: 'replayed_code' });
    assert.equal((await w.child(b.childId)).state, 'verifying_install');
    const again = await issueState({ db: w.admin, childId: b.childId });
    const ok = await w.manager.verifyInstall({ childId: b.childId, oauth, state: again });
    assert.deepEqual(ok, { ok: true, state: 'active' });
    assert.equal(w.installs.length, 1);
    assert.equal(w.installs[0].botToken, oauth.botToken);
    assert.equal((await w.child(b.childId)).state, 'active');
  } finally { await w.close(); }
});

test('every way an install can be wrong is refused, by name, and changes nothing', async () => {
  const w = await world();
  try {
    const cases = [
      ['wrong_user', { exchange: { userId: 'U0OTHER1' } }],
      ['wrong_workspace', { exchange: { teamId: 'T0OTHER' } }],
      ['org_wide', { exchange: { orgWide: true } }],
      ['extra_scope', { exchange: { scopes: ['assistant:write', 'chat:write', 'im:history', 'files:read'] } }],
      ['missing_scope', { exchange: { scopes: ['chat:write', 'im:history'] } }],
    ];
    for (const [reason, script] of cases) {
      const b = await w.verifying();
      w.fake.script(script);
      const s = w.fake.secretsOf(b.appId);
      const oauth = await createAdminClient({ fetch: w.fake.fetch }).exchangeCode({ clientId: s.clientId, clientSecret: s.clientSecret, code: w.fake.code(b.appId) });
      assert.deepEqual(await w.manager.verifyInstall({ childId: b.childId, oauth, state: b.state }), { ok: false, reason }, reason);
      assert.equal((await w.child(b.childId)).state, 'verifying_install', reason);
    }
    assert.equal(w.installs.length, 0);
    // another child's app, a user-scope grant, a state for a different child, one that ran out, and no approval at all
    const b = await w.verifying();
    const o = await w.exchange(b);
    assert.equal((await w.manager.verifyInstall({ childId: b.childId, oauth: { ...o, appId: 'A0OTHER1' }, state: b.state })).reason, 'wrong_app');
    const c = await w.verifying();
    const oc = await w.exchange(c);
    assert.equal((await w.manager.verifyInstall({ childId: c.childId, oauth: { ...oc, userScopes: ['identity.basic'] }, state: c.state })).reason, 'not_bot_only');
    const d = await w.verifying();
    const od = await w.exchange(d);
    const other = await w.verifying();
    assert.equal((await w.manager.verifyInstall({ childId: d.childId, oauth: od, state: other.state })).reason, 'wrong_app');
    const e = await w.verifying();
    await w.raw.query(`UPDATE slack_managed_oauth_states SET expires_at = now() - interval '1 minute' WHERE child_id = $1`, [e.childId]);
    assert.equal((await w.manager.verifyInstall({ childId: e.childId, oauth: await w.exchange(e), state: e.state })).reason, 'expired_state');
    const f = await w.created();
    assert.equal((await w.manager.verifyInstall({ childId: f.childId, oauth: {}, state: 'x'.repeat(40) })).reason, 'not_approved');
  } finally { await w.close(); }
});

test('a state is spent by exactly one of two callers at once', async () => {
  const w = await world();
  try {
    const b = await w.created();
    await w.request(b, 'request_install');
    await w.manager.runOnce();
    const s = await issueState({ db: w.admin, childId: b.childId });
    const results = await Promise.allSettled([consumeState({ db: w.mgr, state: s }), consumeState({ db: w.mgr, state: s })]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(results.find((r) => r.status === 'rejected').reason.reason, 'replayed_code');
    assert.equal((await w.raw.query('SELECT state_hash FROM slack_managed_oauth_states')).rows.length, 0);
    assert.ok(!(await w.raw.query('SELECT * FROM slack_managed_oauth_states')).rows.some((r) => JSON.stringify(r).includes(s)), 'only a hash is kept');
  } finally { await w.close(); }
});

test('retiring goes one approved step at a time down to a deleted app and a freed slot', async () => {
  const w = await world();
  try {
    const b = await w.verifying();
    const oauth = await w.exchange(b);
    await w.manager.verifyInstall({ childId: b.childId, oauth, state: b.state });
    const seen = [];
    for (let i = 0; i < 6 && (await w.child(b.childId)).state !== 'retired'; i++) {
      await w.request(b, 'retire');
      const r = await w.manager.runOnce();
      assert.equal(r.outcome.result, 'done', JSON.stringify([r, w.fake.requests.at(-1)]));
      seen.push(r.outcome.state);
    }
    assert.deepEqual(seen, ['disabled', 'uninstall_pending', 'delete_pending', 'retired']);
    assert.deepEqual(w.fake.requests.slice(-2).map((q) => q.method), ['auth.revoke', 'apps.manifest.delete']);
    assert.equal(w.fake.apps.get(b.appId).deleted, true);
    assert.notEqual((await w.raw.query('SELECT released_at FROM slack_managed_slots WHERE child_id = $1', [b.childId])).rows[0].released_at, null);
  } finally { await w.close(); }
});

test('the manager refuses to start in production without an isolated login', async () => {
  const { requireSlackManagedLogin } = await import('@archie/db');
  const { startManager } = await import('../src/managed/start-manager.js');
  const raw = await openTestDb();
  try {
    await migrateUp(raw);
    const common = { db: raw, requireLogin: requireSlackManagedLogin, fetch: async () => { throw new Error('no network'); }, configToken: 'x', environment: 'dev', workspaceId: WS, managerAppId: MGR };
    // this test login is a superuser, which no isolated login may be
    await assert.rejects(startManager({ ...common, env: { NODE_ENV: 'production' } }), /not an isolated slack_managed_manager login/);
    assert.equal(typeof (await startManager({ ...common, env: { NODE_ENV: 'test' } })).runOnce, 'function');
  } finally { await raw.close(); }
});
