// Who may use archie, kept in the database (migration 0029).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPeople, migrateUp, startPeople } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

const OWNER = { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1' };
const who = (person) => { const [surface, externalUserId] = person.split(':'); return { surface, externalUserId }; };
const [STATE, PROOF] = ['a'.repeat(64), 'b'.repeat(64)];
const denied = (promise, what) => assert.rejects(promise, { code: '42501' }, what);

async function setup(o = {}) {
  const db = await openTestDb();
  await migrateUp(db);
  await startPeople(db, { ...OWNER, generation: 'g1', first: { people: ['slack:UOWNER', 'slack:UANN', 'discord:12345'], tools: ['slack:UANN'] }, ...o });
  const user = crypto.randomUUID();
  await db.query("INSERT INTO users (id, display_name) VALUES ($1, 'o')", [user]);
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'UOWNER')", [user]);
  await db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'slack', 'T1', 'UOWNER', 'D1', 'A1')", [user]);
  const people = createPeople(asService(db, 'worker'));
  return {
    db,
    may: (person) => people.allowed(who(person)),
    tools: (person) => people.toolsAllowed(who(person)),
    propose: async (action, person, { tools = false, surface = 'slack', workspace = 'T1', actor = 'UOWNER', channel = 'D1', delivery = crypto.randomUUID() } = {}) =>
      (await asService(db, 'gateway').query('SELECT * FROM people_propose($1, $2, $3, $4, $5, $6, $7, $8)', [surface, workspace, actor, channel, action, person, tools, delivery])).rows[0],
    // As web: a sign-in begun for this proposal, by this person, then the yes.
    confirm: async (id, { surface = 'slack', workspace = 'T1', actor = 'UOWNER' } = {}) => {
      const web = asService(db, 'web');
      if (!(await web.query('SELECT * FROM people_start($1, $2)', [id, STATE])).rows.length) return 'over';
      const { rows: [r] } = await web.query('SELECT * FROM people_signed($1, $2, $3, $4, $5)', [STATE, surface, workspace, actor, PROOF]);
      return r.status === 'signed' ? (await web.query('SELECT people_confirm($1, $2) AS s', [id, PROOF])).rows[0].s : r.status;
    },
  };
}

test('without a policy nobody is let in; one that was not allowed to begin is held for the owner, whatever rows are there', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const people = createPeople(asService(db, 'gateway'));
    await db.query("INSERT INTO people (person) VALUES ('slack:UOLD')");
    assert.equal(await people.allowed(who('slack:UOLD')), false);
    assert.equal(await people.allowed(who('slack:UOWNER')), false);
    assert.deepEqual(await startPeople(db, { ...OWNER, generation: 'g1' }), { held: true });
    assert.equal(await people.allowed(who('slack:UOWNER')), true);
    assert.equal(await people.allowed(who('slack:UOLD')), false);
    assert.equal((await db.query('SELECT 1 FROM people')).rows.length, 0);
    await assert.rejects(startPeople(db, { ...OWNER, generation: 'g1', first: { people: [], tools: ['slack:UANN'] } }), /tools/);
  } finally { await db.close(); }
});

test('the first lists count once; later settings change nothing', async () => {
  const { db, may, tools } = await setup();
  try {
    for (const p of ['slack:UOWNER', 'slack:UANN', 'discord:12345']) assert.equal(await may(p), true, p);
    assert.equal(await may('discord:99999'), false);
    assert.equal(await may('slack:12345'), false, 'the service is part of who it is');
    assert.deepEqual([await tools('slack:UOWNER'), await tools('slack:UANN'), await tools('discord:12345')], [true, true, false]);
    assert.deepEqual(await startPeople(db, { ...OWNER, generation: 'g1', first: { people: ['discord:99999'], tools: [] } }), { held: false });
    assert.equal(await may('discord:99999'), false);
    assert.equal(await may('slack:UANN'), true);
  } finally { await db.close(); }
});

test('a change needs the proposal and the confirmation, and each counts once', async () => {
  const { db, may, tools, propose, confirm } = await setup();
  try {
    const add = await propose('allow', 'discord:99999');
    assert.equal(add.status, 'proposed');
    assert.equal(await may('discord:99999'), false, 'not before it is confirmed');
    assert.equal(await confirm(add.proposal, { actor: 'UANN' }), 'not_owner');
    assert.equal(await confirm(add.proposal, { workspace: 'T2' }), 'not_owner');
    assert.equal(await confirm(add.proposal), 'done');
    assert.equal(await may('discord:99999'), true);
    assert.equal(await confirm(add.proposal), 'over');
    const remove = await propose('remove', 'slack:UANN');
    assert.equal(await confirm(remove.proposal), 'done');
    assert.deepEqual([await may('slack:UANN'), await tools('slack:UANN')], [false, false]);
    assert.equal(await confirm(add.proposal), 'over');
    const more = await propose('allow', 'discord:12345', { tools: true });
    assert.equal(await confirm(more.proposal), 'done');
    assert.equal(await tools('discord:12345'), true);
    const { rows } = await db.query('SELECT action, person, tools, by_owner FROM people_changes ORDER BY revision');
    assert.deepEqual(rows.map((r) => [r.action, r.person, r.tools]), [['begin', null, null], ['allow', 'discord:99999', false], ['remove', 'slack:UANN', false], ['allow', 'discord:12345', true]]);
    assert.ok(rows.every((r) => r.by_owner === 'slack:UOWNER'));
  } finally { await db.close(); }
});

test('only the owner, in their own direct message with archie\'s app, can propose; the owner cannot be taken off', async () => {
  const { db, propose } = await setup();
  try {
    for (const wrong of [{ actor: 'UANN' }, { workspace: 'T2' }, { surface: 'discord' }, { channel: 'C1' }, { channel: null }, { actor: null }, { workspace: null }]) {
      assert.deepEqual(await propose('allow', 'discord:99999', wrong), { status: 'channel' in wrong ? 'elsewhere' : 'not_owner', proposal: null }, JSON.stringify(wrong));
    }
    assert.equal((await propose('remove', 'slack:UOWNER')).status, 'owner');
    assert.equal((await propose('allow', 'slack:UOWNER')).status, 'owner');
    assert.equal((await propose('remove', 'discord:99999')).status, 'no_change');
    assert.equal((await propose('allow', 'slack:UANN', { tools: true })).status, 'no_change');
    for (const bad of ['slack:uann', 'slack:UANN\n', ' slack:UANN', 'discord:1', 'teams:U1', 'UANN', '', null]) assert.equal((await propose('allow', bad)).status, 'bad_request', String(bad));
    assert.equal((await propose('drop', 'discord:99999')).status, 'bad_request');
    await db.query("UPDATE owner_dms SET app = 'A2'");
    assert.equal((await propose('allow', 'discord:99999')).status, 'elsewhere');
    assert.equal((await db.query('SELECT 1 FROM people_proposals')).rows.length, 0);
  } finally { await db.close(); }
});

test('a proposal is over when it is late, replaced, or the list or the restore is another', async () => {
  const { db, may, propose, confirm } = await setup();
  try {
    const late = await propose('allow', 'discord:99999');
    await db.query("UPDATE people_proposals SET expires_at = now() - interval '1 second'");
    assert.equal(await confirm(late.proposal), 'over');
    const replaced = await propose('allow', 'discord:99999');
    const newest = await propose('remove', 'slack:UANN');
    assert.equal(await confirm(replaced.proposal), 'over');
    await db.query('UPDATE people_policy SET revision = revision + 1');
    assert.equal(await confirm(newest.proposal), 'over');
    const before = await propose('allow', 'discord:99999');
    await startPeople(db, { owner: 'discord:12345', app: 'D9', generation: 'g2' });
    assert.equal(await confirm(before.proposal), 'over');
    assert.equal(await confirm(before.proposal, { surface: 'discord', workspace: '', actor: '12345' }), 'over');
    assert.deepEqual([await may('discord:12345'), await may('slack:UOWNER'), await may('discord:99999')], [true, false, false]);
    await startPeople(db, { ...OWNER, generation: 'g3' });
    assert.equal(await may('discord:12345'), false, 'an owner of before is on the list only if they were put there');
  } finally { await db.close(); }
});

test('a late start for another owner, workspace or app is refused in the same restore, and changes nothing', async () => {
  const { db, may, propose, confirm } = await setup();
  try {
    const open = await propose('allow', 'discord:99999');
    const all = async () => (await Promise.all(['people_policy', 'people', 'people_proposals', 'people_changes'].map((name) => db.query(`SELECT * FROM ${name} ORDER BY 1`)))).map((r) => r.rows);
    const before = await all();
    for (const other of [{ owner: 'discord:12345', workspaceId: '', app: 'D9' }, { ...OWNER, workspaceId: 'T0000OTHER' }, { ...OWNER, app: 'A0000OTHER' }]) {
      await assert.rejects(startPeople(db, { ...other, generation: 'g1' }), { code: 'PEOPLE_OWNER' });
    }
    assert.deepEqual(await all(), before);
    assert.equal(await may('slack:UOWNER'), true);
    assert.notEqual(await confirm(open.proposal), 'over');
  } finally { await db.close(); }
});

test('after a restore only the owner gets in, also when the same programs start again', async () => {
  const { db, may, tools, propose, confirm } = await setup();
  try {
    const open = await propose('allow', 'discord:99999');
    for (let i = 0; i < 2; i += 1) assert.deepEqual(await startPeople(db, { ...OWNER, generation: 'g2', first: { people: ['slack:UANN'], tools: [] } }), { held: true });
    assert.deepEqual([await may('slack:UANN'), await tools('slack:UANN'), await may('slack:UOWNER')], [false, false, true]);
    assert.equal(await confirm(open.proposal), 'over');
    // The owner looks at the list that came back and says it is right.
    const { proposal } = await propose('look', null);
    assert.equal(await confirm(proposal, { actor: 'UANN' }), 'not_owner');
    assert.equal(await may('slack:UANN'), false);
    assert.equal(await confirm(proposal), 'done');
    assert.deepEqual([await may('slack:UANN'), await tools('slack:UANN')], [true, true]);
    assert.deepEqual(await startPeople(db, { ...OWNER, generation: 'g2' }), { held: false });
    assert.equal((await db.query('SELECT action FROM people_changes ORDER BY revision DESC LIMIT 1')).rows[0].action, 'keep');
    assert.equal(await confirm((await propose('look', null)).proposal), 'over', 'with nothing held there is nothing to say yes to');
  } finally { await db.close(); }
});

test('a list that came back can be corrected first: it stays held through that, and only the corrected list, confirmed whole, counts', async () => {
  const { db, may, tools, propose, confirm } = await setup();
  try {
    // discord:12345 was taken off before; the restored list has them again, and slack:UANN has tools they should not have.
    await startPeople(db, { ...OWNER, generation: 'g2' });
    const held = async () => (await db.query('SELECT held FROM people_policy')).rows[0].held;
    const out = async (when) => assert.deepEqual([await held(), await may('discord:12345'), await may('slack:UANN'), await tools('slack:UANN'), await may('slack:UOWNER')], [true, false, false, false, true], when);
    await out('restored');
    const early = await propose('look', null);
    const remove = await propose('remove', 'discord:12345');
    assert.equal(await confirm(early.proposal), 'over', 'replaced');
    assert.equal(await confirm(remove.proposal), 'done');
    await out('one person taken off');
    const seen = await propose('look', null);
    await db.query('UPDATE people_proposals SET proof_hash = $1', [PROOF]);
    const { rows: [shown] } = await asService(db, 'web').query('SELECT * FROM people_shown($1, $2)', [seen.proposal, PROOF]);
    assert.deepEqual([shown.held, shown.list], [true, [{ person: 'slack:UANN', tools: true }]]);
    assert.equal(await confirm((await propose('allow', 'slack:UANN')).proposal), 'done');
    await out('tools taken away');
    assert.equal(await confirm((await propose('allow', 'discord:99999')).proposal), 'done');
    await out('somebody added');
    assert.equal(await may('discord:99999'), false);
    // A confirmation of the list as it was before those changes ends nothing.
    await db.query("INSERT INTO people_proposals (revision, action, tools, expires_at, delivery, proof_hash) SELECT revision - 1, 'look', false, now() + interval '1 hour', 'old', $1 FROM people_policy", [PROOF]);
    const { rows: [old] } = await db.query("SELECT id FROM people_proposals WHERE delivery = 'old'");
    assert.equal((await asService(db, 'web').query('SELECT people_confirm($1, $2) AS s', [old.id, PROOF])).rows[0].s, 'over');
    await out('an older list confirmed');
    assert.equal(await confirm((await propose('look', null)).proposal), 'done');
    assert.deepEqual([await held(), await may('slack:UANN'), await tools('slack:UANN'), await may('discord:99999'), await may('discord:12345')], [false, true, false, true, false]);
  } finally { await db.close(); }
});

test('on Telegram and the page only an account linked to the owner counts, also while the list is held, and it ends with the owner', async () => {
  const { db, may, tools, propose } = await setup();
  try {
    const { rows: [{ user_id: owner }] } = await db.query("SELECT user_id FROM identities WHERE external_user_id = 'UOWNER'");
    const { rows: [ann] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const link = (user, surface, id, at = '') => db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user, surface, at, id]);
    await link(ann.id, 'slack', 'UANN', 'T1');
    assert.equal(await may(`web:${owner}`), false, 'nothing is linked yet');
    await link(owner, 'web', owner);
    await link(owner, 'telegram', '77');
    await link(ann.id, 'web', ann.id);
    await link(ann.id, 'telegram', '78');
    const asked = async () => Promise.all([`web:${owner}`, 'telegram:77', `web:${ann.id}`, 'telegram:78', 'telegram:79', 'telegram:', 'telegram', 'web:UOWNER'].map(may));
    const only = [true, true, false, false, false, false, false, false];
    assert.deepEqual(await asked(), only);
    assert.equal(await tools('telegram:77'), true);
    assert.equal(await tools('telegram:78'), false, 'Ann may connect tools, but not from there');
    assert.equal(await may('discord:77'), false, 'the same id elsewhere is somebody else');
    assert.equal((await propose('allow', 'telegram:78')).status, 'bad_request');
    await db.query('UPDATE people_policy SET held = true');
    assert.deepEqual(await asked(), only);
    // The same id in another workspace is not the owner's account.
    await db.query("UPDATE people_policy SET owner_workspace = 'T2'");
    assert.equal(await may('telegram:77'), false);
    await db.query("UPDATE people_policy SET owner_workspace = 'T1', owner = 'slack:UANN'");
    assert.deepEqual(await asked(), [false, false, true, true, false, false, false, false], 'another owner');
    await db.query('DELETE FROM people_policy');
    assert.deepEqual(await asked(), Array(8).fill(false));
  } finally { await db.close(); }
});

test('one message makes one proposal: delivered again it gets the same one, and never takes the place of a newer one', async () => {
  const { db, propose, confirm } = await setup();
  try {
    const rows = async () => (await db.query('SELECT id FROM people_proposals')).rows.map((r) => r.id);
    const first = await propose('allow', 'discord:99999', { delivery: 'm1' });
    assert.deepEqual(await Promise.all([1, 2].map(() => propose('allow', 'discord:99999', { delivery: 'm1' }))), [first, first]);
    assert.deepEqual(await rows(), [first.proposal]);
    const newer = await propose('remove', 'slack:UANN', { delivery: 'm2' });
    assert.deepEqual(await propose('allow', 'discord:99999', { delivery: 'm1' }), { status: 'repeat', proposal: null });
    assert.deepEqual(await rows(), [newer.proposal]);
    assert.equal(await confirm(newer.proposal), 'done');
    assert.equal((await propose('remove', 'slack:UANN', { delivery: 'm2' })).status, 'no_change', 'done, and said so');
    assert.equal((await propose('allow', 'discord:99999', { delivery: 'm1' })).status, 'repeat');
    // What came to nothing the first time comes to nothing later too.
    assert.equal((await propose('remove', 'discord:99999', { delivery: 'm3' })).status, 'no_change');
    assert.equal(await confirm((await propose('allow', 'discord:99999')).proposal), 'done');
    assert.equal((await propose('remove', 'discord:99999', { delivery: 'm3' })).status, 'repeat');
    // Somebody else's message uses up nothing of the owner's.
    assert.equal((await propose('remove', 'discord:99999', { delivery: 'm4', actor: 'UANN' })).status, 'not_owner');
    assert.equal((await propose('remove', 'discord:99999', { delivery: 'm4' })).status, 'proposed');
    for (const none of [null, '']) assert.equal((await propose('allow', 'discord:88888', { delivery: none })).status, 'bad_request');
  } finally { await db.close(); }
});

test('a program can ask about one person and nothing else; only the gateway proposes, only web confirms', async () => {
  const { db, propose } = await setup();
  try {
    const { proposal } = await propose('allow', 'discord:99999');
    for (const service of ['gateway', 'web', 'worker']) {
      const own = asService(db, service);
      assert.equal(await createPeople(own).allowed(who('slack:UANN')), true, service);
      for (const table of ['people', 'people_policy', 'people_proposals', 'people_changes']) {
        await denied(own.query(`SELECT count(*) FROM ${table}`), `${service} reads ${table}`);
        await denied(own.query(`DELETE FROM ${table}`), `${service} empties ${table}`);
      }
      await denied(own.query("INSERT INTO people (person) VALUES ('slack:UEVE')"), service);
      await denied(own.query('UPDATE people_policy SET held = false'), service);
      await denied(own.query('SELECT * FROM people_open($1)', [proposal]), service);
      if (service !== 'web') {
        await denied(own.query('SELECT * FROM people_start($1, $2)', [proposal, STATE]), service);
        await denied(own.query("SELECT * FROM people_signed($1, 'slack', 'T1', 'UOWNER', $2)", [STATE, PROOF]), service);
        await denied(own.query('SELECT * FROM people_shown($1, $2)', [proposal, PROOF]), service);
        await denied(own.query('SELECT people_confirm($1, $2)', [proposal, PROOF]), service);
      }
      if (service !== 'gateway') await denied(own.query("SELECT people_propose('slack', 'T1', 'UOWNER', 'D1', 'allow', 'slack:UEVE', false, 'k')"), service);
    }
  } finally { await db.close(); }
});

test('a removal waits for what was let in before it, and the next question is answered no', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const { db, may, propose, confirm } = await setup();
  try {
    const { proposal } = await propose('remove', 'slack:UANN');
    await db.query('UPDATE people_proposals SET proof_hash = $1', [PROOF]);
    const order = [];
    let removal;
    await db.transaction(async (tx) => {
      assert.equal((await tx.query("SELECT people_may('slack:UANN', false) AS ok")).rows[0].ok, true);
      removal = db.transaction(async (other) => (await other.query('SELECT people_confirm($1, $2) AS s', [proposal, PROOF])).rows[0].s).then((s) => { order.push(s); });
      await new Promise((r) => { setTimeout(r, 300); });
      order.push('admitted');
    });
    await removal;
    assert.deepEqual(order, ['admitted', 'done']);
    assert.equal(await may('slack:UANN'), false);
    assert.equal(await confirm(proposal), 'over');
  } finally { await db.close(); }
});

test('a policy that cannot be read lets nobody through', async () => {
  const people = createPeople({ query: async () => { throw new Error('no database'); } });
  await assert.rejects(people.allowed(who('slack:UOWNER')), /no database/);
  assert.equal(await createPeople({ query: async () => ({ rows: [] }) }).allowed(who('slack:UOWNER')), false);
});

test('a sign-in counts for one proposal, once, and only the newest one; without its proof nothing is shown or changed', async () => {
  const { db, propose, may } = await setup();
  const web = asService(db, 'web');
  const start = async (id, state) => (await web.query('SELECT * FROM people_start($1, $2)', [id, state])).rows[0];
  const signed = async (state, proof, actor = 'UOWNER') => (await web.query("SELECT * FROM people_signed($1, 'slack', 'T1', $2, $3)", [state, actor, proof])).rows[0].status;
  const shown = async (id, proof) => (await web.query('SELECT * FROM people_shown($1, $2)', [id, proof])).rows[0];
  const yes = async (id, proof) => (await web.query('SELECT people_confirm($1, $2) AS s', [id, proof])).rows[0].s;
  const [one, two, proof] = ['1', '2', '3'].map((c) => c.repeat(64));
  try {
    const { proposal } = await propose('allow', 'discord:99999', { tools: true });
    for (const none of [null, '', proof]) assert.deepEqual([await shown(proposal, none), await yes(proposal, none)], [undefined, 'over'], 'not signed in');
    assert.equal(await start(proposal, null), undefined);
    assert.deepEqual(await start(proposal, one), { surface: 'slack', workspace: 'T1' });
    await start(proposal, two);
    assert.equal(await signed(one, proof), 'over', 'begun again since');
    assert.equal(await signed(two, proof, 'UANN'), 'not_owner');
    assert.equal(await signed(two, proof), 'over', 'used up by whoever came first');
    await start(proposal, one);
    assert.equal(await signed(one, null), 'over');
    await start(proposal, one);
    assert.equal(await signed(one, proof), 'signed');
    assert.equal(await signed(one, proof), 'over');
    assert.deepEqual(await shown(proposal, proof), { action: 'allow', person: 'discord:99999', tools: true, held: false, owner: 'slack:UOWNER',
      list: [{ person: 'discord:12345', tools: false }, { person: 'slack:UANN', tools: true }] });
    assert.equal(await yes(proposal, two), 'over');
    assert.equal(await may('discord:99999'), false);
    const other = await propose('remove', 'slack:UANN');
    assert.equal(await yes(other.proposal, proof), 'over', 'the proof is for the one before');
    assert.equal(await shown(proposal, proof), undefined);
    await start(other.proposal, one);
    assert.equal(await signed(one, proof), 'signed');
    assert.equal(await start(other.proposal, two) && await yes(other.proposal, proof), 'over', 'a new sign-in ends the one before');
    assert.equal(await signed(two, proof), 'signed');
    assert.deepEqual([await yes(other.proposal, proof), await yes(other.proposal, proof), await start(other.proposal, one)], ['done', 'over', undefined]);
    assert.equal(await may('slack:UANN'), false);
  } finally { await db.close(); }
});

test('web learns whose archie this is, and no other program does', async () => {
  const { db } = await setup();
  try {
    const row = async (service, person = 'slack:UOWNER') => (await asService(db, service).query('SELECT * FROM people_owner($1)', [person])).rows[0];
    const owner = async (service) => (await row(service))?.id ?? null;
    const { rows: [{ user_id: user }] } = await db.query("SELECT user_id FROM identities WHERE external_user_id = 'UOWNER'");
    assert.equal(await owner('web'), user);
    for (const service of ['gateway', 'worker']) await denied(owner(service), service);
    // since moves when that person is taken off, and stays when somebody else is, or when they are let in again.
    const since = async (person) => Number((await row('web', person)).since);
    const [mine, theirs] = [await since('slack:UOWNER'), await since('discord:12345')];
    for (const action of ['remove', 'allow']) {
      await db.query('INSERT INTO people_changes (revision, action, person, tools, by_owner) SELECT max(revision) + 1, $1, $2, false, $3 FROM people_changes', [action, 'discord:12345', 'slack:UOWNER']);
      assert.deepEqual([await since('slack:UOWNER'), await since('discord:12345')], [mine, theirs + 1 + (mine - theirs)], action);
    }
    // The same id in another workspace, or on another service, is somebody else.
    await db.query("UPDATE people_policy SET owner_workspace = 'T2'");
    assert.equal(await owner('web'), null);
    await db.query('DELETE FROM people_policy');
    assert.equal(await owner('web'), null);
  } finally { await db.close(); }
});
