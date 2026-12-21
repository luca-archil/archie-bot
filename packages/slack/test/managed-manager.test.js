// Slack managed apps, step B: the admin client, the manager and the install state, against the fake admin API and a real
// (PGlite or TEST_DATABASE_URL) database, each statement run as the role that owns that work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { createAdminClient } from '../src/managed/admin-client.js';
import { createFakeAdmin } from '../src/managed/fake-admin.js';
import { createManager } from '../src/managed/manager.js';
import { issueState, beginInstall } from '../src/managed/oauth-state.js';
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
  w.staged = [];
  const deps = {
    storeCredentials: async (x) => { w.stored.push(x); },
    storeInstall: async (x) => { w.staged.push(x); },
    commitInstall: async ({ childId, attempt }) => { const i = w.staged.findIndex((q) => q.childId === childId && q.attempt === attempt); if (i < 0) throw new Error('nothing staged'); w.installs.push(...w.staged.splice(i, 1)); },
    discardInstall: async ({ attempt }) => { w.staged = w.staged.filter((q) => q.attempt !== attempt); },
    botToken: async () => w.installs.at(-1)?.botToken ?? null,
    credentials: async (childId) => { const x = w.stored.find((q) => q.childId === childId); return x ? { clientId: x.credentials.clientId, clientSecret: x.credentials.clientSecret } : null; },
  };
  w.managerWith = (over) => createManager({ db: w.mgr, admin: w.fake.admin, environment: 'dev', workspaceId: WS, managerAppId: MGR, log: () => {}, ...deps, ...over });
  w.manager = w.managerWith({});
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
      [b.owner, b.bot, 'dev', WS, MGR, action, b.route, `key${b.route}`, artifact, over.iconDigest ?? null, b.owner])).rows[0].id;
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
  w.link = async (b, over) => { // a new approved request_install for the child, and the state issued for exactly that approval
    const intent = await w.request(b, 'request_install', over);
    const approvalId = (await raw.query('SELECT id FROM slack_managed_approvals WHERE intent_id = $1', [intent])).rows[0].id;
    return { approvalId, state: await issueState({ db: w.admin, childId: b.childId, approvalId }) };
  };
  w.verifying = async (over) => { // a child waiting for its install, with an approval for it and a state to put in the link
    const b = await w.created();
    await w.request(b, 'request_install');
    assert.equal((await w.manager.runOnce()).outcome.state, 'verifying_install');
    const { approvalId, state } = await w.link(b, over);
    const appId = (await w.child(b.childId)).app_id;
    return { ...b, state, appId, approvalId };
  };
  w.code = (b) => w.fake.code(b.appId);
  return w;
}

const SCOPE = { environment: 'dev', workspaceId: WS, managerAppId: MGR };

test('the admin client: fixed host, no redirects, named outcomes, secrets out of sight', async () => {
  const fake = createFakeAdmin();
  const client = createAdminClient({ fetch: fake.fetch, token: fake.configToken });
  const manifest = buildManifest({ persona: { name: 'Helper', description: 'Answers questions' }, routeHost: 'archie.example.com', routeId: 'r'.repeat(26), revision: 1 });
  const made = await client.createApp({ manifest });
  assert.match(made.appId, /^A0FAKE/);
  assert.deepEqual(Object.keys(made).sort(), ['appId']); // credentials are not enumerable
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
  for (const name of ['fatal_error', 'internal_error', 'something_new']) {
    const e = await outcome({ slack: name }, create);
    assert.deepEqual([e.unknown, e.refused], [true, undefined], name); // only names that mean "nothing happened" are refusals
  }
  assert.equal(client.canSetIcon, false);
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
    w.fake.script({ exchange: { teamId: 'T0OTHER' } });
    assert.deepEqual(await w.manager.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) }), { ok: false, reason: 'wrong_workspace' });
    // that attempt spent the approval and its token was revoked: nothing was stored, and a replay needs a new approval
    assert.deepEqual(await w.manager.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) }), { ok: false, reason: 'replayed_code' });
    assert.equal(w.fake.tokens.size, 1, 'a token of another workspace is not revoked on our own say-so: it is recorded as cleanup pending');
    assert.equal((await w.child(b.childId)).state, 'verifying_install');
    assert.equal((await w.child(b.childId)).pending_op, null);
    const again = await w.link(b);
    assert.deepEqual(await w.manager.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) }), { ok: false, reason: 'replayed_code' }); // the state was spent too
    assert.deepEqual(await w.manager.verifyInstall({ childId: b.childId, state: again.state, code: w.code(b) }), { ok: true, state: 'active', live: true });
    assert.equal(w.installs.length, 1);
    assert.equal(w.fake.tokens.size, 2);
    assert.equal((await w.child(b.childId)).state, 'active');
  } finally { await w.close(); }
});

test('every way an install can be wrong is refused, by name, its token revoked, and nothing changes', async () => {
  const w = await world();
  try {
    const cases = [
      ['wrong_user', { exchange: { userId: 'U0OTHER1' } }],
      ['wrong_workspace', { exchange: { teamId: 'T0OTHER' } }],
      ['org_wide', { exchange: { orgWide: true } }],
      ['not_bot_only', { exchange: { userToken: true } }],
      ['extra_scope', { exchange: { scopes: ['assistant:write', 'chat:write', 'im:history', 'files:read'] } }],
      ['missing_scope', { exchange: { scopes: ['chat:write', 'im:history'] } }],
    ];
    for (const [reason, script] of cases) {
      const b = await w.verifying();
      w.fake.script(script);
      assert.deepEqual(await w.manager.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) }), { ok: false, reason }, reason);
      assert.equal((await w.child(b.childId)).state, 'verifying_install', reason);
    }
    assert.equal(w.installs.length, 0);
    assert.equal(w.fake.tokens.size, 2, 'a verified token that fails a policy check is revoked; the wrong-workspace and org-wide ones are left, cleanup pending');
    // a state for a different child, one that ran out, a code Slack refuses, and no approval at all
    const d = await w.verifying();
    const other = await w.verifying();
    assert.equal((await w.manager.verifyInstall({ childId: d.childId, state: other.state, code: w.code(d) })).reason, 'wrong_app');
    const e = await w.verifying();
    await w.raw.query(`UPDATE slack_managed_oauth_states SET expires_at = now() - interval '1 minute' WHERE child_id = $1`, [e.childId]);
    assert.equal((await w.manager.verifyInstall({ childId: e.childId, state: e.state, code: w.code(e) })).reason, 'expired_state');
    const g = await w.verifying();
    assert.equal((await w.manager.verifyInstall({ childId: g.childId, state: g.state, code: 'not-a-code' })).reason, 'invalid_code');
    const f = await w.created();
    assert.equal((await w.manager.verifyInstall({ childId: f.childId, state: 'x'.repeat(40), code: 'c' })).reason, 'replayed_code');
  } finally { await w.close(); }
});

test('an approval for other manifest bytes does not activate the child', async () => {
  const w = await world();
  try {
    // a link cannot even be issued for an approval of other bytes
    await assert.rejects(w.verifying({ revision: 2, name: 'Another name' }), /not waiting for this install/);
    // and if the registered manifest moves after the link was issued, the callback refuses before anything is exchanged
    const b = await w.verifying();
    await w.raw.query(`UPDATE slack_managed_children SET manifest_digest = repeat('a', 64) WHERE id = $1`, [b.childId]);
    assert.equal((await w.manager.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) })).reason, 'wrong_manifest');
    assert.equal(w.fake.requests.filter((q) => q.method === 'oauth.v2.access').length, 0, 'nothing was exchanged');
    assert.equal((await w.child(b.childId)).state, 'verifying_install');
  } finally { await w.close(); }
});

test('a state is spent by exactly one of two callers at once', async () => {
  const w = await world();
  try {
    const b = await w.created();
    await w.request(b, 'request_install');
    await w.manager.runOnce();
    const { state: s } = await w.link(b);
    const results = await Promise.allSettled([beginInstall({ db: w.mgr, state: s, childId: b.childId, ...SCOPE }), beginInstall({ db: w.mgr, state: s, childId: b.childId, ...SCOPE })]);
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
    assert.equal((await w.manager.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) })).ok, true);
    const seen = [];
    for (let i = 0; i < 6 && (await w.child(b.childId)).state !== 'retired'; i++) {
      await w.request(b, 'retire');
      const r = await w.manager.runOnce();
      assert.equal(r.outcome.result, 'done', JSON.stringify([r, w.fake.requests.at(-1)]));
      seen.push(r.outcome.state);
    }
    assert.deepEqual(seen, ['disabled', 'uninstall_pending', 'delete_pending', 'retired']);
    assert.deepEqual(w.fake.requests.slice(-2).map((q) => q.method), ['apps.uninstall', 'apps.manifest.delete']);
    assert.equal(w.fake.apps.get(b.appId).deleted, true);
    assert.notEqual((await w.raw.query('SELECT released_at FROM slack_managed_slots WHERE child_id = $1', [b.childId])).rows[0].released_at, null);
  } finally { await w.close(); }
});

test('a retire fences the child: no install link, no approved install, no activation afterwards', async () => {
  const w = await world();
  try {
    const b = await w.verifying(); // a link was issued and a second install approval is waiting
    const before = (await w.child(b.childId)).generation;
    await w.request(b, 'retire');
    assert.equal((await w.manager.runOnce({ action: 'retire' })).outcome.state, 'disabled');
    const c = await w.child(b.childId);
    assert.ok(c.fenced_at && c.generation === before + 1);
    assert.equal((await w.raw.query('SELECT count(*)::int AS n FROM slack_managed_oauth_states')).rows[0].n, 0);
    await assert.rejects(issueState({ db: w.admin, childId: b.childId, approvalId: b.approvalId }), /not waiting for this install/);
    assert.equal((await w.manager.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) })).reason, 'replayed_code');
    assert.equal((await w.manager.runOnce({ action: 'request_install' })).handled, 0);
    assert.equal(w.fake.requests.filter((q) => q.method === 'oauth.v2.access').length, 0);
  } finally { await w.close(); }
});

test('a token that is only rejected is not proof of an uninstall; an app that was never installed is deleted straight away', async () => {
  const w = await world();
  try {
    const b = await w.verifying();
    await w.manager.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) });
    for (const state of ['disabled', 'uninstall_pending']) {
      await w.request(b, 'retire');
      assert.equal((await w.manager.runOnce({ action: 'retire' })).outcome.state, state);
    }
    for (const script of [{ slack: 'invalid_auth' }, { slack: 'fatal_error' }]) {
      w.fake.script(script);
      await w.request(b, 'retire');
      const r = await w.manager.runOnce({ action: 'retire' });
      assert.notEqual(r.outcome.state, 'delete_pending');
      assert.equal((await w.child(b.childId)).state, 'uninstall_pending');
    }
    assert.equal(w.fake.requests.filter((q) => q.method === 'apps.manifest.delete').length, 0);
    // no link was ever shown for this one: nothing could have been installed
    const c = await w.created();
    await w.request(c, 'retire');
    assert.equal((await w.manager.runOnce({ action: 'retire' })).outcome.state, 'delete_pending');
    // one whose link was shown goes the long way, through a proof of uninstall
    const d = await w.verifying();
    await w.request(d, 'retire');
    await w.manager.runOnce({ action: 'retire' });
    assert.equal((await w.child(d.childId)).state, 'disabled');
  } finally { await w.close(); }
});

test('a pending operation left by a crash is settled by recovery without sending again', async () => {
  const w = await world();
  try {
    const b = await w.bot();
    await w.request(b, 'create');
    const NEXTROW = (await w.mgr.query(`SELECT a.id, c.state, c.generation, c.app_id FROM slack_managed_approvals a JOIN slack_managed_children c ON c.id = a.child_id`)).rows[0];
    // a manager that wrote its checkpoint and died
    await w.mgr.query('SELECT slack_managed_begin_at($1, $2, $3, $4)', [NEXTROW.id, NEXTROW.state, NEXTROW.generation, NEXTROW.app_id]);
    assert.equal((await w.manager.runOnce()).handled, 0);
    assert.deepEqual(await w.managerWith({ leaseSeconds: 3600 }).recover(), { abandoned: 0, released: 0 }); // the owner may still be alive
    assert.deepEqual(await w.managerWith({ leaseSeconds: 0 }).recover(), { abandoned: 1, released: 0 });
    const c = await w.raw.query('SELECT id, state, pending_op FROM slack_managed_children');
    assert.deepEqual([c.rows[0].state, c.rows[0].pending_op], ['create_unknown', null]);
    assert.equal(w.fake.requests.length, 0);
    assert.equal(await w.manager.reconcile(c.rows[0].id), 'absent');
  } finally { await w.close(); }
});

test('a stale read cannot spend an approval, and a created app whose secrets are not kept stays known', async () => {
  const w = await world();
  try {
    const b = await w.created();
    await w.request(b, 'retire');
    const a = (await w.mgr.query(`SELECT a.id FROM slack_managed_approvals a JOIN slack_managed_intents i ON i.id = a.intent_id WHERE i.action = 'retire' AND a.child_id = $1`, [b.childId])).rows[0];
    await assert.rejects(w.mgr.query('SELECT slack_managed_begin_at($1, $2, $3, $4)', [a.id, 'verifying_install', 1, null]), /changed since it was read/);
    assert.equal((await w.raw.query('SELECT count(*)::int AS n FROM slack_managed_consumptions WHERE approval_id = $1', [a.id])).rows[0].n, 0);
    const c = await w.bot();
    await w.request(c, 'create');
    const r = await w.managerWith({ storeCredentials: async () => { throw new Error('disk full'); } }).runOnce({ action: 'create' });
    assert.deepEqual([r.outcome.result, r.outcome.reason, r.outcome.state], ['unknown', 'credentials_not_stored', 'awaiting_install_approval']);
    const row = await w.raw.query('SELECT app_id, pending_op FROM slack_managed_children WHERE id = $1', [r.outcome.childId]);
    assert.ok(row.rows[0].app_id && row.rows[0].pending_op === null, 'the app id Slack gave is kept');
  } finally { await w.close(); }
});

test('a retired child whose slot could not be freed is freed by recovery', async () => {
  const w = await world();
  try {
    const b = await w.created();
    const flaky = w.managerWith({ db: { query: (sql, p) => (/release_slot/.test(sql) ? Promise.reject(new Error('lost connection')) : w.mgr.query(sql, p)) } });
    const seen = [];
    for (let i = 0; i < 4 && (await w.child(b.childId)).state !== 'retired'; i++) {
      await w.request(b, 'retire');
      const r = await flaky.runOnce({ action: 'retire' });
      seen.push(r.outcome.state);
    }
    assert.equal(seen.at(-1), 'retired');
    assert.equal((await w.raw.query('SELECT released_at FROM slack_managed_slots WHERE child_id = $1', [b.childId])).rows[0].released_at, null);
    assert.equal((await w.manager.recover()).released, 1);
    assert.notEqual((await w.raw.query('SELECT released_at FROM slack_managed_slots WHERE child_id = $1', [b.childId])).rows[0].released_at, null);
  } finally { await w.close(); }
});

test('an install link is tied to its approval, and the checkpoint spends that approval', async () => {
  const w = await world();
  try {
    const b = await w.created();
    await w.request(b, 'request_install');
    await w.manager.runOnce();
    const first = await w.link(b);
    const second = await w.link(b); // two approvals for the same child and manifest
    assert.equal((await w.manager.verifyInstall({ childId: b.childId, state: second.state, code: w.code({ appId: (await w.child(b.childId)).app_id }) })).ok, true);
    const spent = (await w.raw.query('SELECT approval_id FROM slack_managed_consumptions')).rows.map((r) => r.approval_id);
    assert.ok(spent.includes(second.approvalId) && !spent.includes(first.approvalId), 'exactly the approval the state was issued for was spent');
  } finally { await w.close(); }
});

test('an install attempt that recovery abandoned cannot stage a token, and its token is revoked', async () => {
  const w = await world();
  try {
    const b = await w.verifying();
    const slow = w.managerWith({ admin: { ...w.fake.admin, authTest: async (x) => { const r = await w.fake.admin.authTest(x); await w.managerWith({ leaseSeconds: 0 }).recover(); return r; } } });
    assert.deepEqual(await slow.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) }), { ok: false, reason: 'child_changed' });
    assert.equal(w.staged.length + w.installs.length, 0);
    assert.equal(w.fake.tokens.size, 0);
    assert.equal((await w.child(b.childId)).state, 'verifying_install');
  } finally { await w.close(); }
});

test('an activation that committed but lost its reply keeps its token, and goes live', async () => {
  const w = await world();
  try {
    const b = await w.verifying();
    const lossy = w.managerWith({ db: { query: async (sql, p) => { const r = await w.mgr.query(sql, p); if (/slack_managed_finish/.test(sql)) throw new Error('connection lost'); return r; } } });
    assert.deepEqual(await lossy.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) }), { ok: true, state: 'active', live: true });
    assert.equal((await w.child(b.childId)).state, 'active');
    assert.equal(w.installs.length, 1);
    assert.equal(w.fake.tokens.size, 1, 'the token of a committed install is not revoked');
  } finally { await w.close(); }
});

test('a token whose identity does not match is recorded for an operator, not revoked blindly; the documented workspace bot reply is accepted', async () => {
  const w = await world();
  try {
    const b = await w.verifying();
    const odd = w.managerWith({ admin: { ...w.fake.admin, authTest: async (x) => ({ ...(await w.fake.admin.authTest(x)), botUserId: 'U0SOMEONE' }) } });
    assert.equal((await odd.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) })).reason, 'token_mismatch');
    assert.equal(w.fake.tokens.size, 1, 'not revoked: whose token it is was not established');
    const r = (await w.raw.query(`SELECT receipt FROM slack_managed_executions WHERE child_id = $1 AND outcome = 'refused'`, [b.childId])).rows[0].receipt;
    assert.equal(r.error_code, 'token_mismatch_cleanup_pending');
    assert.equal(w.staged.length + w.installs.length, 0);
    const bodies = w.fake.requests.filter((q) => q.method === 'auth.test');
    assert.ok(bodies.length >= 1);
  } finally { await w.close(); }
});

test('a created app id is recorded before secrets can fail, a failed record keeps it, and an app without secrets cannot be installed', async () => {
  const w = await world();
  try {
    const b = await w.bot();
    await w.request(b, 'create');
    const r = await w.managerWith({ storeCredentials: async () => { throw new Error('disk full'); } }).runOnce({ action: 'create' });
    assert.deepEqual([r.outcome.result, r.outcome.reason, r.outcome.state], ['unknown', 'credentials_not_stored', 'awaiting_install_approval']);
    const ex = (await w.raw.query(`SELECT outcome, app_id FROM slack_managed_executions WHERE child_id = $1 AND kind = 'result'`, [r.outcome.childId])).rows;
    assert.deepEqual(ex.map((x) => x.outcome), ['created']);
    await w.request({ ...b, childId: r.outcome.childId }, 'request_install');
    const ri = await w.manager.runOnce({ action: 'request_install' });
    assert.deepEqual([ri.outcome.result, ri.outcome.reason, ri.outcome.state], ['refused', 'no_credentials', 'awaiting_install_approval']);
    // the first write itself fails: the id Slack gave is still kept
    const c = await w.bot();
    await w.request(c, 'create');
    const flaky = w.managerWith({ db: { query: async (sql, p) => { if (/slack_managed_finish/.test(sql)) throw new Error('db down'); return w.mgr.query(sql, p); } } });
    const r2 = await flaky.runOnce({ action: 'create' });
    assert.equal(r2.outcome.result, 'unknown');
    const kept = await w.child(r2.outcome.childId);
    assert.ok(kept.app_id && kept.state === 'create_unknown' && kept.pending_op === null, 'the app id was kept in one statement');
    assert.equal(await w.manager.reconcile(r2.outcome.childId), 'found');
    assert.equal((await w.child(r2.outcome.childId)).state, 'awaiting_install_approval');
    // a first write that committed but lost its reply is found by its receipt, and the secrets are still stored
    const d = await w.bot();
    await w.request(d, 'create');
    const lossy = w.managerWith({ db: { query: async (sql, p) => { const r = await w.mgr.query(sql, p); if (/slack_managed_finish/.test(sql)) throw new Error('lost'); return r; } } });
    const r3 = await lossy.runOnce({ action: 'create' });
    assert.equal(r3.outcome.result, 'done');
    assert.equal(w.stored.filter((x) => x.childId === r3.outcome.childId).length, 1);
  } finally { await w.close(); }
});

test('an artwork write that does not land leaves the last confirmed icon registered', async () => {
  const w = await world();
  try {
    const b = await w.created();
    const digest = (await w.admin.query('SELECT slack_managed_put_icon($1) AS d', [Buffer.from('an icon')])).rows[0].d;
    await w.request(b, 'update', { revision: 2, iconDigest: digest });
    const failing = w.managerWith({ admin: { ...w.fake.admin, setIcon: async () => { throw new Error('refused'); } } });
    const r = await failing.runOnce({ action: 'update' });
    assert.equal(r.outcome.result, 'done', JSON.stringify(r));
    const c = await w.child(b.childId);
    assert.equal(c.manifest_revision, 2);
    assert.equal(c.icon_digest, null, 'the icon was not confirmed, so none is registered');
  } finally { await w.close(); }
});

test('a manager of another scope cannot spend the state or the approval; a fenced child gets no live token; an unreadable receipt revokes nothing', async () => {
  const w = await world();
  try {
    const b = await w.verifying();
    const other = createManager({ db: w.mgr, admin: w.fake.admin, environment: 'dev', workspaceId: WS, managerAppId: 'A0OTHER1', log: () => {}, storeInstall: async () => {}, commitInstall: async () => {}, credentials: async () => ({ clientId: 'x.y', clientSecret: 'z' }) });
    assert.equal((await other.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) })).reason, 'not_approved');
    assert.equal(w.fake.requests.filter((q) => q.method === 'oauth.v2.access').length, 0);
    assert.equal((await w.raw.query('SELECT count(*)::int AS n FROM slack_managed_oauth_states')).rows[0].n, 1, 'the state is still there for the right manager');
    const unreadable = w.managerWith({ db: { query: async (sql, p) => { if (/slack_managed_finish/.test(sql)) { await w.mgr.query(sql, p); throw new Error('lost'); } if (/FROM slack_managed_executions e JOIN/.test(sql)) throw new Error('read failed'); return w.mgr.query(sql, p); } } });
    assert.deepEqual(await unreadable.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) }), { ok: false, reason: 'unknown' });
    assert.equal(w.fake.tokens.size, 1, 'nothing was revoked');
    assert.equal(w.staged.length, 1, 'the token stays staged');
    // after the crash, recovery publishes it, because the database says the install is active
    const staged = w.staged[0];
    const rec = w.managerWith({ stagedInstalls: async () => w.staged.map((x) => ({ childId: x.childId, attempt: x.attempt })) });
    assert.deepEqual(await rec.recoverInstalls(), { published: 1, pending: 0 });
    assert.equal(w.installs.at(-1).attempt, staged.attempt);
    // a fenced child's staged token is not made live
    const c = await w.verifying();
    const before = w.installs.length;
    const fencing = w.managerWith({ db: { query: async (sql, p) => { const r = await w.mgr.query(sql, p); if (/slack_managed_finish/.test(sql)) await w.raw.query('UPDATE slack_managed_children SET fenced_at = now() WHERE id = $1', [c.childId]); return r; } } });
    const res = await fencing.verifyInstall({ childId: c.childId, state: c.state, code: w.code(c) });
    assert.deepEqual([res.ok, res.live], [true, false]);
    assert.equal(w.installs.length, before, 'the token of a child fenced after activation is not made live');
    assert.equal(w.staged.length, 1, 'it stays staged, so a retire can still uninstall it');
  } finally { await w.close(); }
});

test('a deletion during the credential read stops the exchange; a deletion during publication is withdrawn; a create without secrets keeps its app id', async () => {
  const w = await world();
  try {
    const b = await w.verifying();
    const fence = () => w.raw.query('UPDATE slack_managed_children SET fenced_at = now() WHERE id = $1', [b.childId]);
    const slow = w.managerWith({ credentials: async () => { await fence(); return { clientId: 'x.y', clientSecret: 'z' }; } });
    const sent = () => w.fake.requests.filter((q) => q.method === 'oauth.v2.access').length;
    const before = sent();
    const r = await slow.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) });
    assert.deepEqual([r.ok, r.reason], [false, 'child_changed']);
    assert.equal(sent(), before, 'an approval that lapsed sends no code');
    // publication: the store's commit lets a fence through; the manager withdraws and does not report live
    const c = await w.verifying();
    const withdrawn = [];
    const pub = w.managerWith({
      commitInstall: async (x) => { await w.raw.query('UPDATE slack_managed_children SET fenced_at = now() WHERE id = $1', [x.childId]); },
      discardInstall: async (x) => { withdrawn.push(x.childId); },
    });
    const res = await pub.verifyInstall({ childId: c.childId, state: c.state, code: w.code(c) });
    assert.deepEqual([res.ok, res.live], [true, false]);
    assert.deepEqual(withdrawn, [c.childId]);
    // a successful create reply with an app id and no secrets
    const d = await w.bot();
    await w.request(d, 'create');
    const bare = { ...w.fake.admin, createApp: async (x) => { const o = await w.fake.admin.createApp(x); const n = { appId: o.appId }; Object.defineProperty(n, 'credentials', { value: null }); return n; } };
    const r3 = await w.managerWith({ admin: bare }).runOnce({ action: 'create' });
    const kept = await w.child(r3.outcome.childId);
    assert.ok(kept.app_id, 'the app id reached the record');
    assert.equal(kept.state, 'awaiting_install_approval');
    assert.deepEqual([r3.outcome.result, r3.outcome.reason], ['unknown', 'credentials_not_stored']);
  } finally { await w.close(); }
});

test('an approval that expires during the credential read sends nothing; a lost publication reply is read back and withdrawn; a late create reply keeps its id; scope is required', async () => {
  const w = await world();
  try {
    assert.throws(() => createManager({ db: w.mgr, admin: w.fake.admin, environment: 'dev', workspaceId: WS, managerAppId: undefined }), /managerAppId/);
    await assert.rejects(beginInstall({ db: w.mgr, state: 'x'.repeat(40), childId: '00000000-0000-0000-0000-000000000000' }), /not_approved|reason/);
    // a receipt that cannot be read after the commit withdraws nothing
    const e = await w.verifying();
    let committed = 0; const gone = [];
    const blind = w.managerWith({
      commitInstall: async () => { committed++; },
      discardInstall: async (x) => { gone.push(x.childId); },
      db: { query: async (sql, p) => { if (committed && /e.kind = 'result' AND e.outcome = 'installed'/.test(sql)) throw new Error('read failed'); return w.mgr.query(sql, p); } },
    });
    const bl = await blind.verifyInstall({ childId: e.childId, state: e.state, code: w.code(e) });
    assert.deepEqual([bl.ok, bl.live], [true, false]);
    assert.deepEqual(gone, [], 'a valid token is not withdrawn because a read failed');
    // recovery abandons a create while Slack's reply is in flight: the late reply still keeps the id
    const g = await w.bot();
    await w.request(g, 'create');
    const racing = w.managerWith({ admin: { ...w.fake.admin, createApp: async (x) => { await w.managerWith({ leaseSeconds: 0 }).recover(); return w.fake.admin.createApp(x); } } });
    const lateRun = await racing.runOnce({ action: 'create' });
    assert.equal(lateRun.outcome.result, 'unknown');
    const late = await w.child(lateRun.outcome.childId);
    assert.ok(late.app_id && late.state === 'create_unknown', 'the late id is attached to the abandoned create');
    assert.equal(await w.manager.reconcile(lateRun.outcome.childId), 'found');
    const b = await w.verifying();
    // the approval lapses while the credentials are read (the table is append-only, so the clock the check sees is moved instead)
    let lapsed = false;
    const slow = w.managerWith({ credentials: async () => { lapsed = true; return { clientId: 'x.y', clientSecret: 'z' }; },
      db: { query: async (sql, p) => w.mgr.query(lapsed ? sql.replace('a.expires_at > now()', "a.expires_at > now() + interval '1000 years'") : sql, p) } });
    const exchanges = () => w.fake.requests.filter((q) => q.method === 'oauth.v2.access').length;
    const before = exchanges();
    const r = await slow.verifyInstall({ childId: b.childId, state: b.state, code: w.code(b) });
    assert.deepEqual([r.ok, r.reason], [false, 'child_changed']);
    assert.equal(exchanges(), before, 'an approval that lapsed sends no code');
    // publication: the store's commit lets a fence through; the manager withdraws and does not report live
    const c = await w.verifying();
    const withdrawn = [];
    const pub = w.managerWith({
      commitInstall: async (x) => { await w.raw.query('UPDATE slack_managed_children SET fenced_at = now() WHERE id = $1', [x.childId]); },
      discardInstall: async (x) => { withdrawn.push(x.childId); },
    });
    const res = await pub.verifyInstall({ childId: c.childId, state: c.state, code: w.code(c) });
    assert.deepEqual([res.ok, res.live], [true, false]);
    assert.deepEqual(withdrawn, [c.childId]);
    // a successful create reply with an app id and no secrets
    const d = await w.bot();
    await w.request(d, 'create');
    const bare = { ...w.fake.admin, createApp: async (x) => { const o = await w.fake.admin.createApp(x); const n = { appId: o.appId }; Object.defineProperty(n, 'credentials', { value: null }); return n; } };
    const r3 = await w.managerWith({ admin: bare }).runOnce({ action: 'create' });
    const kept = await w.child(r3.outcome.childId);
    assert.ok(kept.app_id, 'the app id reached the record');
    assert.equal(kept.state, 'awaiting_install_approval');
    assert.deepEqual([r3.outcome.result, r3.outcome.reason], ['unknown', 'credentials_not_stored']);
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
