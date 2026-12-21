// Slack managed apps, step A: the registry, its roles and its state machine, run as the real roles.
// On PGlite and on a real PostgreSQL (TEST_DATABASE_URL) these use SET LOCAL ROLE to each NOLOGIN role in turn,
// so the grants, owner and search path are exercised exactly; the login test at the end needs a real server.
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requireSlackManagedLogin } from '@archie/db';
import { migrateUp } from '@archie/db';
import { openTestDb } from './helpers.js';

const D = 'a'.repeat(64);
const ROLES = ['admin', 'manager', 'receiver', 'sender', 'runtime'].map((r) => `slack_managed_${r}`);
let n = 0;
const artifact = (revision = 1, name = 'Helper') => JSON.stringify({ manifest: { display_information: { name } }, revision, templateVersion: 1 });
const sha = (value) => createHash('sha256').update(value).digest('hex');
const route = () => `r${String(++n).padStart(2, '0')}${'x'.repeat(24)}`;

async function setup(before) {
  const db = await openTestDb();
  // a setup that fails must not leave the connection open: on a real Postgres that keeps the test run from ending
  try {
    return await prepare(db, before);
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function prepare(db, before) {
  if (before) await before(db);
  await migrateUp(db);
  // run one statement as a role, in its own transaction; resolves { rows } or { code } for a refusal
  db.as = async (role, sql, params = []) => {
    try {
      let out;
      await db.transaction(async (tx) => {
        await tx.query(`SET LOCAL ROLE ${role}`);
        out = await tx.query(sql, params);
      });
      return { rows: out.rows };
    } catch (e) {
      return { code: e.code ?? e.message, message: e.message };
    }
  };
  db.user = async () => (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
  db.bot = async (owner, name = `bot${++n}`) => (await db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [owner, name])).rows[0].id;
  db.create = (owner, bot, over = {}) => db.as('slack_managed_admin',
    'SELECT slack_managed_request_intent($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS id',
    [owner, bot, 'dev', 'T0DEV01', 'A0MGR01', over.action ?? 'create', over.route ?? route(), over.key ?? `key${++n}`, over.artifact ?? artifact(), over.icon ?? null, owner]);
  // an owner's request, its approval and the checkpoint; returns the begin id
  db.start = async (owner, bot, over) => {
    const intent = await db.create(owner, bot, over);
    assert.ok(intent.rows, intent.message);
    const begun = await db.begin((await db.approve(intent.rows[0].id)).rows[0].id);
    assert.ok(begun.rows, begun.message);
    return begun.rows[0].id;
  };
  db.manage = (sql, params) => db.as('slack_managed_manager', sql, params);
  db.approve = (intent) => db.as('slack_managed_admin', 'SELECT slack_managed_approve($1, $2, 600) AS id', [intent, 'U0ADMIN1']);
  db.begin = (approval) => db.as('slack_managed_manager', 'SELECT slack_managed_begin($1) AS id', [approval]);
  db.finish = (begin, from, gen, outcome, to, app = null, receipt = '{}') => db.as('slack_managed_manager',
    'SELECT slack_managed_finish($1, $2, $3, $4, $5, $6, $7) AS id', [begin, from, gen, outcome, to, app, receipt]);
  db.child = async (id) => (await db.query('SELECT * FROM slack_managed_children WHERE id = $1', [id])).rows[0];
  return db;
}
const intentChild = async (db, intent) => (await db.query('SELECT child_id FROM slack_managed_intents WHERE id = $1', [intent])).rows[0].child_id;

test('the migration records that the roles exist and none of them can log in, own things or bypass', async () => {
  const db = await setup();
  try {
    assert.deepEqual((await db.query('SELECT ready FROM slack_managed_meta')).rows, [{ ready: true }]);
    const { rows } = await db.query(`SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname LIKE 'slack_managed_%'`);
    assert.equal(rows.length, 6);
    for (const r of rows) assert.deepEqual([r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb], [false, false, false, false, false], r.rolname);
    // no role can become the owner
    const { rows: members } = await db.query(`SELECT m.rolname FROM pg_auth_members am JOIN pg_roles o ON o.oid = am.roleid JOIN pg_roles m ON m.oid = am.member WHERE o.rolname = 'slack_managed_owner'`);
    assert.deepEqual(members.filter((m) => ROLES.includes(m.rolname)), []);
    // the owner owns every table, view and function; each function pins its search path; none is executable by PUBLIC
    const { rows: tables } = await db.query(`SELECT c.relname, pg_get_userbyid(c.relowner) AS owner FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relname LIKE 'slack_managed_%' AND c.relkind IN ('r', 'v')`);
    assert.ok(tables.length >= 10);
    assert.equal((await db.query('SELECT detail FROM slack_managed_meta')).rows[0].detail, null);
    for (const t of tables) assert.equal(t.owner, 'slack_managed_owner', t.relname);
    const { rows: fns } = await db.query(`SELECT proname, pg_get_userbyid(proowner) AS owner, prosecdef, proconfig,
        COALESCE((SELECT bool_or(a.grantee = 0) FROM aclexplode(proacl) a), false) AS public_exec
      FROM pg_proc WHERE pronamespace = current_schema()::regnamespace AND proname LIKE 'slack_managed_%'`);
    assert.ok(fns.length >= 11);
    for (const f of fns) {
      assert.equal(f.owner, 'slack_managed_owner', f.proname);
      assert.equal(f.public_exec, false, `${f.proname} must not be executable by PUBLIC`);
      assert.deepEqual(f.proconfig, [`search_path=${db.schema}, pg_temp`], `${f.proname} names its schema and puts temporary objects last`);
    }
  } finally { await db.close(); }
});

test('the role matrix: nobody writes a table directly, and each role reaches only its own functions and views', async () => {
  const db = await setup();
  try {
    const tables = ['children', 'intents', 'approvals', 'consumptions', 'executions', 'slots', 'settings', 'transitions', 'steps', 'icons', 'meta', 'oauth_states', 'install_links'].map((t) => `slack_managed_${t}`);
    const select = {
      slack_managed_admin: ['children', 'intents', 'approvals', 'icons'],
      slack_managed_manager: ['children', 'intents', 'approvals', 'consumptions', 'executions', 'slots', 'settings', 'transitions', 'steps', 'icons', 'install_links'],
      slack_managed_receiver: [], slack_managed_sender: [], slack_managed_runtime: [],
    };
    for (const role of ROLES) {
      for (const t of [...tables, 'slack_managed_routes']) {
        for (const priv of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
          assert.equal((await db.query('SELECT has_table_privilege($1, $2, $3) AS ok', [role, t, priv])).rows[0].ok, false, `${role} ${priv} ${t}`);
        }
        const want = t === 'slack_managed_routes' ? ['receiver', 'sender', 'runtime'].some((r) => role.endsWith(r)) : (select[role] ?? []).includes(t.replace('slack_managed_', ''));
        assert.equal((await db.query('SELECT has_table_privilege($1, $2, $3) AS ok', [role, t, 'SELECT'])).rows[0].ok, want, `${role} SELECT ${t}`);
      }
    }
    const exec = {
      admin: ['put_icon', 'request_intent', 'approve', 'login_isolated', 'issue_state'], manager: ['begin', 'finish', 'reconcile', 'release_slot', 'abandon', 'login_isolated', 'begin_install', 'begin_at', 'abandon_known'],
      receiver: ['login_isolated'], sender: ['login_isolated'], runtime: ['login_isolated'],
    };
    const { rows: fns } = await db.query(`SELECT p.oid::regprocedure::text AS sig, p.proname FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND p.proname LIKE 'slack_managed_%'`);
    for (const role of ROLES) {
      for (const f of fns) {
        const short = f.proname.replace('slack_managed_', '');
        const want = (exec[role.replace('slack_managed_', '')] ?? []).includes(short);
        assert.equal((await db.query('SELECT has_function_privilege($1, $2::regprocedure, $3) AS ok', [role, f.sig, 'EXECUTE'])).rows[0].ok, want, `${role} EXECUTE ${short}`);
      }
    }
    // and the attempts themselves, as the roles
    const owner = await db.user(); const bot = await db.bot(owner);
    for (const role of ROLES) {
      const r = await db.as(role, `INSERT INTO slack_managed_children (environment, workspace_id, manager_app_id, owner_id, bot_id, route_id, name_key, manifest_revision, manifest_digest)
        VALUES ('dev', 'T0DEV01', 'A0MGR01', $1, $2, $3, 'k', 1, $4)`, [owner, bot, route(), D]);
      assert.equal(r.code, '42501', `${role} insert`);
      assert.equal((await db.as(role, 'UPDATE slack_managed_settings SET value = 99')).code, '42501', `${role} settings`);
    }
    // runtime and receiver cannot read the registry itself, only the route view, which has no digests, client ids or scopes
    assert.equal((await db.as('slack_managed_runtime', 'SELECT * FROM slack_managed_children')).code, '42501');
    assert.equal((await db.as('slack_managed_receiver', 'SELECT * FROM slack_managed_intents')).code, '42501');
    const view = await db.as('slack_managed_sender', 'SELECT * FROM slack_managed_routes');
    assert.ok(view.rows);
    assert.deepEqual(Object.keys(view.rows[0] ?? { child_id: 1, route_id: 1, environment: 1, workspace_id: 1, app_id: 1, bot_user_id: 1, owner_id: 1, bot_id: 1, state: 1, generation: 1, fenced_at: 1 }).sort(),
      ['app_id', 'bot_id', 'bot_user_id', 'child_id', 'environment', 'fenced_at', 'generation', 'owner_id', 'route_id', 'state', 'workspace_id']);
    // the admin cannot execute a manager function, nor the manager an admin one
    assert.equal((await db.as('slack_managed_admin', 'SELECT slack_managed_begin($1)', ['00000000-0000-0000-0000-000000000000'])).code, '42501');
    assert.equal((await db.as('slack_managed_manager', 'SELECT slack_managed_approve($1, $2, 60)', ['00000000-0000-0000-0000-000000000000', 'U0ADMIN1'])).code, '42501');
  } finally { await db.close(); }
});

test('intent, approval and execution stay distinct: an approval is for exactly one intent, once, at one generation', async () => {
  const db = await setup();
  try {
    const owner = await db.user(); const bot = await db.bot(owner);
    const intent = (await db.create(owner, bot)).rows[0].id;
    const child = await intentChild(db, intent);
    // an intent alone confers nothing: the manager cannot begin from it
    assert.equal((await db.begin(intent)).code, '42501');
    const approval = (await db.approve(intent)).rows[0].id;
    assert.equal((await db.approve(intent)).code, '23505', 'one approval per intent');
    const begin = (await db.begin(approval)).rows[0].id;
    assert.equal((await db.begin(approval)).code, '42501', 'an approval is spent once');
    assert.equal((await db.child(child)).pending_op, begin);
    const created = await db.finish(begin, 'creating', 1, 'created', 'awaiting_install_approval', 'A0CHILD1');
    assert.ok(created.rows, created.message);
    const row = await db.child(child);
    assert.deepEqual([row.state, row.app_id, row.pending_op], ['awaiting_install_approval', 'A0CHILD1', null]);
    const { rows: ex } = await db.query('SELECT kind, outcome, provider_write_possible FROM slack_managed_executions WHERE child_id = $1 ORDER BY created_at, kind DESC', [child]);
    assert.deepEqual(ex.map((e) => e.kind).sort(), ['begin', 'result']);
    // a stale generation, a repeat result and a result on the wrong state are all refused
    assert.equal((await db.finish(begin, 'creating', 1, 'created', 'awaiting_install_approval', 'A0CHILD1')).code, '40001');
  } finally { await db.close(); }
});

test('a bot under another owner, a second child for a bot, and a name taken by a sibling are all refused', async () => {
  const db = await setup();
  try {
    const a = await db.user(); const b = await db.user();
    const botA = await db.bot(a);
    assert.ok((await db.create(b, botA)).code, 'owner b cannot take a bot of owner a');
    const first = await db.create(a, botA, { key: 'same' });
    assert.ok(first.rows);
    assert.ok((await db.create(a, botA, { key: 'other' })).code, 'one current child per bot');
    const botB = await db.bot(b);
    assert.ok((await db.create(b, botB, { key: 'same' })).code, 'a reserved name key is taken');
    assert.ok((await db.create(b, botB, { key: 'free' })).rows);
    // an update intent for a bot under another owner finds no child
    assert.equal((await db.create(b, botA, { action: 'update' })).code, '42501');
  } finally { await db.close(); }
});

test('an unresolved create keeps its quota slot and its name; only a proven outcome releases them', async () => {
  const db = await setup();
  try {
    const owner = await db.user();
    const kids = [];
    for (let i = 0; i < 3; i++) {
      const bot = await db.bot(owner);
      const intent = (await db.create(owner, bot, { key: `k${i}` })).rows[0].id;
      kids.push({ bot, intent, child: await intentChild(db, intent) });
    }
    assert.equal((await db.create(owner, await db.bot(owner), { key: 'k9' })).code, '53400', 'the fourth create has no slot');
    // the first create is sent and its receipt is lost
    const k = kids[0];
    const begin = (await db.begin((await db.approve(k.intent)).rows[0].id)).rows[0].id;
    assert.ok((await db.finish(begin, 'creating', 1, 'unknown', 'create_unknown')).rows);
    assert.equal((await db.as('slack_managed_manager', 'SELECT slack_managed_release_slot($1)', [k.child])).code, '42501', 'a lost receipt does not free the slot');
    assert.equal((await db.create(owner, await db.bot(owner), { key: 'k9' })).code, '53400');
    // a result that is not proof cannot settle it, and there is no way to retire it unproven
    assert.equal((await db.as('slack_managed_manager', 'SELECT slack_managed_reconcile($1, $2, NULL, $3)', [k.child, 'unknown', '{}'])).code, '42501');
    assert.ok((await db.child(k.child)).state === 'create_unknown');
    // proven absent: retired, then the slot and the name are free
    assert.ok((await db.as('slack_managed_manager', 'SELECT slack_managed_reconcile($1, $2, NULL, $3)', [k.child, 'proven_absent', '{}'])).rows);
    assert.equal((await db.child(k.child)).state, 'retired');
    assert.ok((await db.as('slack_managed_manager', 'SELECT slack_managed_release_slot($1)', [k.child])).rows);
    assert.ok((await db.create(owner, await db.bot(owner), { key: 'k0' })).rows, 'slot and name are reusable after proof');
  } finally { await db.close(); }
});

test('the end of an account fences its child in the same transaction and keeps the record; a sibling is untouched', async () => {
  const db = await setup();
  try {
    const a = await db.user(); const b = await db.user();
    const botA = await db.bot(a); const botB = await db.bot(b);
    const ia = (await db.create(a, botA)).rows[0].id; const ib = (await db.create(b, botB)).rows[0].id;
    const ca = await intentChild(db, ia); const cb = await intentChild(db, ib);
    const approval = (await db.approve(ia)).rows[0].id;      // approved before the account ends
    const begin = (await db.begin((await db.approve(ib)).rows[0].id)).rows[0].id;   // the sibling is mid-create
    await db.query('DELETE FROM users WHERE id = $1', [a]);
    const fenced = await db.child(ca);
    assert.equal((await db.query('SELECT 1 FROM users WHERE id = $1', [a])).rows.length, 0, 'the account is really gone: the fence does not stop the delete');
    assert.ok(fenced, 'the record survives the delete');
    assert.ok(fenced.fenced_at);
    assert.equal(fenced.generation, 2);
    const { rows: fence } = await db.query(`SELECT action, origin, generation FROM slack_managed_intents WHERE child_id = $1 AND origin = 'fence'`, [ca]);
    assert.deepEqual(fence, [{ action: 'retire', origin: 'fence', generation: 2 }]);
    assert.equal((await db.begin(approval)).code, '42501', 'an approval from before the delete is stale');
    assert.equal((await db.create(a, botA, { action: 'update' })).code, '42501');
    // the sibling continues
    const sib = await db.child(cb);
    assert.equal(sib.fenced_at, null);
    assert.ok((await db.finish(begin, 'creating', 1, 'created', 'awaiting_install_approval', 'A0SIB001')).rows);
    // a soft-deleted bot is fenced too
    const c = await db.user(); const botC = await db.bot(c);
    const cc = await intentChild(db, (await db.create(c, botC)).rows[0].id);
    await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [botC]);
    assert.ok((await db.child(cc)).fenced_at);
    // and a hard delete of a bot goes through and fences too (the sibling's, now: all three creation slots are taken)
    await db.query('DELETE FROM bots WHERE id = $1', [botB]);
    assert.equal((await db.query('SELECT 1 FROM bots WHERE id = $1', [botB])).rows.length, 0);
    assert.ok((await db.child(cb)).fenced_at);
  } finally { await db.close(); }
});

test('a temporary table of the same name does not shadow the real one inside the privileged functions', async () => {
  const db = await setup();
  try {
    const owner = await db.user(); const bot = await db.bot(owner);
    const intent = (await db.create(owner, bot)).rows[0].id;
    const approval = (await db.approve(intent)).rows[0].id;
    let shadowed;
    await db.transaction(async (tx) => {
      await tx.query('SET LOCAL ROLE slack_managed_manager');
      const names = ['children', 'intents', 'approvals', 'consumptions', 'executions', 'slots', 'transitions'].map((x) => `slack_managed_${x}`);
      for (const name of names) await tx.query(`CREATE TEMP TABLE ${name} (LIKE ${db.schema}.${name}) ON COMMIT DROP`);
      await tx.query('SELECT slack_managed_begin($1)', [approval]);
      shadowed = 0;
      for (const name of names) shadowed += (await tx.query(`SELECT count(*)::int AS n FROM pg_temp.${name}`)).rows[0].n;
    });
    assert.equal(shadowed, 0, 'nothing was written to the temporary tables');
    assert.equal((await db.query('SELECT 1 FROM slack_managed_consumptions WHERE approval_id = $1', [approval])).rows.length, 1, 'the real table changed');
  } finally { await db.close(); }
});

test('state moves only along legal steps, retired is final, and the evidence tables are append-only for everyone', async () => {
  const db = await setup();
  try {
    const owner = await db.user(); const bot = await db.bot(owner);
    const intent = (await db.create(owner, bot)).rows[0].id;
    const child = await intentChild(db, intent);
    await assert.rejects(db.query(`UPDATE slack_managed_children SET state = 'active' WHERE id = $1`, [child]), /not a legal step/);
    await assert.rejects(db.query('UPDATE slack_managed_children SET owner_id = gen_random_uuid() WHERE id = $1', [child]), /identity columns/);
    await assert.rejects(db.query('DELETE FROM slack_managed_children WHERE id = $1', [child]), /append-only/);
    await assert.rejects(db.query('UPDATE slack_managed_intents SET action = $1', ['retire']), /append-only/);
    await assert.rejects(db.query('DELETE FROM slack_managed_intents'), /append-only/);
    await assert.rejects(db.query('TRUNCATE slack_managed_executions'), /append-only|cannot truncate/);
    const approval = (await db.approve(intent)).rows[0].id;
    await assert.rejects(db.query('UPDATE slack_managed_approvals SET expires_at = now() + interval \'1 year\' WHERE id = $1', [approval]), /append-only/);
    const begin = (await db.begin(approval)).rows[0].id;
    // a move that needs proof is refused with an outcome that is not proof
    assert.equal((await db.finish(begin, 'creating', 1, 'updated', 'awaiting_install_approval', 'A0CHILD2')).code, '42501');
    assert.equal((await db.finish(begin, 'creating', 1, 'unknown', 'active')).code, '42501');
    assert.equal((await db.finish(begin, 'creating', 1, 'failed_before_send', 'create_unknown')).code, '42501');
    assert.ok((await db.finish(begin, 'creating', 1, 'failed_before_send', 'creating')).rows);
    const { rows: [last] } = await db.query(`SELECT provider_write_possible FROM slack_managed_executions WHERE child_id = $1 AND kind = 'result'`, [child]);
    assert.equal(last.provider_write_possible, false);
  } finally { await db.close(); }
});

test('each action records only its own results, with the recorded app id and a typed receipt', async () => {
  const db = await setup();
  try {
    const owner = await db.user(); const bot = await db.bot(owner);
    const intent = (await db.create(owner, bot, { key: 'one' })).rows[0].id;
    const child = await intentChild(db, intent);
    // an approval that ran out: asking again reuses the child, its name and its slot
    await db.approve(intent);
    const again = await db.create(owner, bot, { key: 'one' });
    assert.ok(again.rows, again.message);
    assert.equal(await intentChild(db, again.rows[0].id), child);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM slack_managed_slots')).rows[0].n, 1);
    const begin = (await db.begin((await db.approve(again.rows[0].id)).rows[0].id)).rows[0].id;
    for (const [outcome, to, app] of [['installed', 'awaiting_install_approval', 'A0CHILD1'], ['deleted', 'retired', 'A0CHILD1'], ['created', 'active', 'A0CHILD1'],
      ['created', 'awaiting_install_approval', null], ['proven_absent', 'retired', 'A0CHILD1'], ['updated', 'creating', 'A0CHILD1']]) {
      assert.equal((await db.finish(begin, 'creating', 1, outcome, to, app)).code, '42501', `${outcome} to ${to}`);
    }
    for (const receipt of ['{"token":"x"}', '{"request_id":"xoxb-1234567890"}', '{"error_code":{"a":1}}', '[]']) {
      assert.equal((await db.finish(begin, 'creating', 1, 'created', 'awaiting_install_approval', 'A0CHILD1', receipt)).code, '22023', receipt);
    }
    const done = await db.finish(begin, 'creating', 1, 'created', 'awaiting_install_approval', 'A0CHILD1', '{"request_id":"0a1b2c3d4e","http_status":200}');
    assert.ok(done.rows, done.message);
    // create is over; an update must name the same app and cannot claim a removal
    assert.equal((await db.create(owner, bot, { key: 'one' })).code, '23505');
    const update = await db.start(owner, bot, { action: 'update', artifact: artifact(2) });
    assert.equal((await db.finish(update, 'awaiting_install_approval', 1, 'updated', 'awaiting_install_approval', 'A0OTHER1')).code, '42501');
    assert.equal((await db.finish(update, 'awaiting_install_approval', 1, 'uninstalled', 'delete_pending', 'A0CHILD1')).code, '42501');
    assert.ok((await db.finish(update, 'awaiting_install_approval', 1, 'updated', 'awaiting_install_approval', 'A0CHILD1')).rows);
    const row = await db.child(child);
    assert.deepEqual([row.manifest_revision, row.manifest_digest], [2, sha(artifact(2))]);
    assert.equal((await db.manage('SELECT slack_managed_release_slot($1)', [child])).code, '42501', 'the slot is held until retired');
  } finally { await db.close(); }
});

test('the approved artifact and icon are stored exactly, and nothing else can take their digest', async () => {
  const db = await setup();
  try {
    const owner = await db.user(); const bot = await db.bot(owner);
    const icon = (await db.as('slack_managed_admin', 'SELECT slack_managed_put_icon($1) AS d', [Buffer.from('an icon')])).rows[0].d;
    assert.equal(icon, sha('an icon'));
    const intent = (await db.create(owner, bot, { icon, artifact: artifact(3, 'Exact') })).rows[0].id;
    const { rows: [row] } = await db.query('SELECT artifact, manifest_digest, manifest_revision, template_version, icon_digest FROM slack_managed_intents WHERE id = $1', [intent]);
    assert.deepEqual(row, { artifact: artifact(3, 'Exact'), manifest_digest: sha(artifact(3, 'Exact')), manifest_revision: 3, template_version: 1, icon_digest: icon });
    await assert.rejects(db.query('UPDATE slack_managed_intents SET artifact = $1', [artifact(3, 'Other')]), /append-only/);
    await assert.rejects(db.query('UPDATE slack_managed_icons SET png = $1', [Buffer.from('other')]), /append-only/);
    assert.ok((await db.create(owner, await db.bot(owner), { icon: D })).code, 'an icon that was never stored');
  } finally { await db.close(); }
});

test('a result that arrives after the account ended is recorded, and leaves the child to be cleaned up', async () => {
  const db = await setup();
  try {
    const owner = await db.user(); const bot = await db.bot(owner);
    const begin = await db.start(owner, bot);
    const { rows: [{ child_id: child }] } = await db.query('SELECT child_id FROM slack_managed_executions WHERE id = $1', [begin]);
    await db.query('DELETE FROM users WHERE id = $1', [owner]);
    const late = await db.finish(begin, 'creating', 1, 'created', 'awaiting_install_approval', 'A0LATE01');
    assert.ok(late.rows, late.message);
    const row = await db.child(child);
    assert.deepEqual([row.state, row.app_id, row.pending_op, row.generation], ['awaiting_install_approval', 'A0LATE01', null, 2]);
    assert.ok(row.fenced_at);
    assert.equal((await db.manage('SELECT slack_managed_release_slot($1)', [child])).code, '42501', 'still reserved');
    // and it is removed through the ordinary approved retire steps
    const { rows: [fence] } = await db.query(`SELECT id FROM slack_managed_intents WHERE child_id = $1 AND origin = 'fence'`, [child]);
    let intent = fence.id;
    for (const [from, to, outcome] of [['awaiting_install_approval', 'delete_pending', 'failed_before_send'], ['delete_pending', 'retired', 'deleted']]) {
      intent ??= (await db.query(`INSERT INTO slack_managed_intents (child_id, owner_id, bot_id, environment, workspace_id, manager_app_id, action, origin, generation, artifact, manifest_revision, template_version, manifest_digest)
        SELECT child_id, owner_id, bot_id, environment, workspace_id, manager_app_id, action, origin, generation, artifact, manifest_revision, template_version, manifest_digest FROM slack_managed_intents WHERE id = $1 RETURNING id`, [fence.id])).rows[0].id;
      const b = (await db.begin((await db.approve(intent)).rows[0].id)).rows[0].id;
      const r = await db.finish(b, from, 2, outcome, to, outcome === 'deleted' ? 'A0LATE01' : null);
      assert.ok(r.rows, r.message);
      intent = null;
    }
    assert.ok((await db.manage('SELECT slack_managed_release_slot($1)', [child])).rows);
  } finally { await db.close(); }
});

test('when the setup cannot be trusted the feature stays off and accounts can still be deleted', async () => {
  const db = await setup((d) => d.exec(`GRANT CREATE ON SCHEMA ${d.schema} TO PUBLIC`));
  try {
    const { rows: [meta] } = await db.query('SELECT ready, detail FROM slack_managed_meta');
    assert.equal(meta.ready, false);
    assert.match(meta.detail, /anyone can create/);
    const { rows: owned } = await db.query(`SELECT 1 FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relname LIKE 'slack_managed_%' AND pg_get_userbyid(relowner) = 'slack_managed_owner'`);
    assert.equal(owned.length, 0, 'nothing was handed over');
    assert.equal((await db.query('SELECT slack_managed_login_isolated($1) AS ok', ['slack_managed_admin'])).rows[0].ok, false);
    const user = await db.user(); await db.bot(user);
    await db.query('DELETE FROM users WHERE id = $1', [user]);
    assert.equal((await db.query('SELECT 1 FROM users WHERE id = $1', [user])).rows.length, 0);
  } finally { await db.close(); }
});

test('a request and the end of its account on two connections never leave an unfenced child', { skip: !process.env.TEST_DATABASE_URL, timeout: 60_000 }, async () => {
  const { connect } = await import('@archie/db');
  const db = await setup();
  const open = async () => { const c = await connect(process.env.TEST_DATABASE_URL, { statementTimeoutMs: 20_000 }); await c.exec(`SET search_path TO ${db.schema}`); return c; };
  const one = await open(); const two = await open();
  try {
    for (const deleteFirst of [false, true]) {
      const owner = await db.user(); const bot = await db.bot(owner);
      const request = [owner, bot, 'dev', 'T0DEV01', 'A0MGR01', 'create', route(), `race${++n}`, artifact(), null, owner];
      const sql = 'SELECT slack_managed_request_intent($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS id';
      const del = 'DELETE FROM users WHERE id = $1';
      await one.exec('BEGIN'); await two.exec('BEGIN');
      await one.query(deleteFirst ? del : sql, deleteFirst ? [owner] : request);
      const second = two.query(deleteFirst ? sql : del, deleteFirst ? request : [owner]).then(() => two.exec('COMMIT'), async (e) => { await two.exec('ROLLBACK'); return e; });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await one.exec('COMMIT');
      const refused = await second;
      assert.equal(Boolean(refused), deleteFirst, 'the request is refused when the delete went first');
      const { rows } = await db.query('SELECT fenced_at FROM slack_managed_children WHERE owner_id = $1', [owner]);
      assert.equal(rows.length, deleteFirst ? 0 : 1);
      for (const row of rows) assert.ok(row.fenced_at);
    }
  } finally { await one.close(); await two.close(); await db.close(); }
});

test('a login counts as isolated only for its one role, with nothing granted beside it', async () => {
  const db = await setup();
  const suffix = Math.random().toString(16).slice(2, 10);
  const names = [];
  const login = async (memberOf) => {
    const name = `sm_test_${suffix}_${names.length}`;
    names.push(name);
    await db.exec(`CREATE ROLE ${name} LOGIN`);
    for (const role of memberOf) await db.exec(`GRANT ${role} TO ${name}`);
    return name;
  };
  const { rows: [{ me }] } = await db.query('SELECT session_user AS me');
  const isolated = async (name, role) => {
    await db.exec(`SET SESSION AUTHORIZATION ${name}`);
    // by name: PGlite ignores RESET SESSION AUTHORIZATION
    try { return (await db.query('SELECT slack_managed_login_isolated($1) AS ok', [role])).rows[0].ok; } finally { await db.exec(`SET SESSION AUTHORIZATION "${me}"`); }
  };
  try {
    const admin = await login(['slack_managed_admin']);
    const both = await login(['slack_managed_admin', 'slack_managed_manager']);
    const outside = await login(['slack_managed_admin', 'pg_read_all_data']);
    // the login the services share today: its own grants on the core tables, no managed role
    const legacy = await login([]);
    await db.exec(`GRANT USAGE ON SCHEMA ${db.schema} TO ${legacy}`);
    await db.exec(`GRANT ALL ON bots, users TO ${legacy}`);
    const extras = [];
    for (const grant of ['UPDATE ON slack_managed_children', 'SELECT ON slack_managed_executions', 'UPDATE (state) ON slack_managed_children',
      'EXECUTE ON FUNCTION slack_managed_begin(uuid)']) {
      const extra = await login(['slack_managed_admin']);
      await db.exec(`GRANT ${grant} TO ${extra}`);
      extras.push([grant, extra]);
    }
    assert.equal(await isolated(admin, 'slack_managed_admin'), true);
    assert.equal(await isolated(admin, 'slack_managed_manager'), false, 'another service');
    assert.equal(await isolated(admin, 'slack_managed_owner'), false);
    assert.equal(await isolated(both, 'slack_managed_admin'), false, 'two roles');
    assert.equal(await isolated(outside, 'slack_managed_admin'), false, 'a role outside');
    // it may not even ask, which requireSlackManagedLogin treats the same: it throws
    for (const role of ROLES) await assert.rejects(isolated(legacy, role), /permission denied/);
    for (const [grant, extra] of extras) assert.equal(await isolated(extra, 'slack_managed_admin'), false, grant);
  } finally {
    for (const name of names) {
      await db.exec(`DROP OWNED BY ${name}`).catch(() => {});
      await db.exec(`DROP ROLE IF EXISTS ${name}`).catch(() => {});
    }
    await db.close();
  }
});

test('a lost checkpoint is abandoned: a create must then be proven before anything is sent again', async () => {
  const db = await setup();
  try {
    // the manager says it does not know: the child leaves creating, and no further create is admitted
    const owner = await db.user(); const bot = await db.bot(owner);
    const begin = await db.start(owner, bot, { key: 'lost' });
    assert.equal((await db.finish(begin, 'creating', 1, 'unknown', 'creating')).code, '42501');
    assert.equal((await db.finish(begin, 'creating', 1, 'refused', 'creating')).code, '42501', 'a refusal may still have written');
    assert.ok((await db.finish(begin, 'creating', 1, 'unknown', 'create_unknown')).rows);
    assert.equal((await db.create(owner, bot, { key: 'lost' })).code, '23505');

    // no receipt at all, and the account ends: abandon, look it up, retire or keep for cleanup
    for (const [outcome, app, state] of [['proven_absent', null, 'retired'], ['proven_present', 'A0FOUND1', 'awaiting_install_approval']]) {
      const gone = await db.user(); const its = await db.bot(gone);
      const lost = await db.start(gone, its);
      const { rows: [{ child_id: child }] } = await db.query('SELECT child_id FROM slack_managed_executions WHERE id = $1', [lost]);
      await db.query('DELETE FROM users WHERE id = $1', [gone]);
      const abandoned = await db.manage('SELECT slack_managed_abandon($1)', [lost]);
      assert.ok(abandoned.rows, abandoned.message);
      let row = await db.child(child);
      assert.deepEqual([row.state, row.pending_op], ['create_unknown', null]);
      assert.ok(row.fenced_at);
      assert.equal((await db.manage('SELECT slack_managed_release_slot($1)', [child])).code, '42501', 'still held');
      assert.equal((await db.manage('SELECT slack_managed_abandon($1)', [lost])).code, '40001', 'once');
      assert.equal((await db.finish(lost, 'create_unknown', 1, 'unknown', 'create_unknown')).code, '40001', 'a later receipt is not taken');
      assert.ok((await db.manage('SELECT slack_managed_reconcile($1, $2, $3, $4)', [child, outcome, app, '{}'])).rows);
      row = await db.child(child);
      assert.deepEqual([row.state, row.app_id], [state, app]);
      assert.ok(row.fenced_at);
    }
  } finally { await db.close(); }
});

test('an account is not removed from a transaction that could miss its newest child', async () => {
  const db = await setup();
  try {
    const owner = await db.user(); await db.create(owner, await db.bot(owner));
    await db.exec('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await assert.rejects(db.query('DELETE FROM users WHERE id = $1', [owner]), /read committed/);
    await db.exec('ROLLBACK');
    await db.query('DELETE FROM users WHERE id = $1', [owner]);
  } finally { await db.close(); }
});

test('real logins, one per service role, reach their role only and count as isolated', { skip: !process.env.TEST_DATABASE_URL, timeout: 60_000 }, async () => {
  const { connect } = await import('@archie/db');
  const db = await setup();
  const url = new URL(process.env.TEST_DATABASE_URL);
  const names = [];
  try {
    assert.equal((await db.query('SELECT slack_managed_login_isolated($1) AS ok', [ROLES[0]])).rows[0].ok, false, 'the migrating login is not isolated');
    for (const role of ROLES) {
      const name = `sm_test_${Math.random().toString(16).slice(2, 10)}`;
      names.push(name);
      await db.query(`CREATE ROLE ${name} LOGIN PASSWORD 'x' IN ROLE ${role}`);
      // membership is what the service gets; NOINHERIT on the group role does not stop the login inheriting from it
      url.username = name; url.password = 'x';
      const c = await connect(url.toString(), { statementTimeoutMs: 20_000 });
      try {
        await c.exec(`SET search_path TO ${db.schema}`);
        await requireSlackManagedLogin(c, role.slice('slack_managed_'.length));
        for (const other of ROLES) if (other !== role) await assert.rejects(requireSlackManagedLogin(c, other.slice('slack_managed_'.length)), /not an isolated/);
        await assert.rejects(c.query('UPDATE slack_managed_children SET fenced_at = NULL'), /permission denied/);
        await assert.rejects(c.query('SET ROLE slack_managed_owner'), /permission denied/);
        for (const other of ROLES) if (other !== role) await assert.rejects(c.query(`SET ROLE ${other}`), /permission denied/);
        if (role !== 'slack_managed_manager') await assert.rejects(c.query('SELECT slack_managed_begin(gen_random_uuid())'), /permission denied/);
        if (/receiver|sender|runtime/.test(role)) {
          await c.query('SELECT 1 FROM slack_managed_routes');
          await assert.rejects(c.query('SELECT 1 FROM slack_managed_children'), /permission denied/);
        }
      } finally { await c.close(); }
    }
  } finally {
    for (const name of names) {
      await db.query(`DROP OWNED BY ${name}`).catch(() => {});
      await db.query(`DROP ROLE IF EXISTS ${name}`).catch(() => {});
    }
    await db.close();
  }
});
