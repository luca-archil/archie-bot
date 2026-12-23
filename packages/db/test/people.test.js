// Who may use archie, kept in the database (migration 0029).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPeople, migrateUp, startPeople } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

const OWNER = { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1' };
const who = (person) => { const [surface, externalUserId] = person.split(':'); return { surface, externalUserId }; };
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
    propose: async (action, person, { tools = false, surface = 'slack', workspace = 'T1', actor = 'UOWNER', channel = 'D1' } = {}) =>
      (await asService(db, 'gateway').query('SELECT * FROM people_propose($1, $2, $3, $4, $5, $6, $7)', [surface, workspace, actor, channel, action, person, tools])).rows[0],
    // The admin login: no program may.
    confirm: async (id, { surface = 'slack', workspace = 'T1', actor = 'UOWNER' } = {}) =>
      (await db.query('SELECT people_confirm($1, $2, $3, $4) AS s', [id, surface, workspace, actor])).rows[0].s,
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
      assert.deepEqual(await propose('allow', 'discord:99999', wrong), { status: 'not_owner', proposal: null }, JSON.stringify(wrong));
    }
    assert.equal((await propose('remove', 'slack:UOWNER')).status, 'owner');
    assert.equal((await propose('allow', 'slack:UOWNER')).status, 'owner');
    assert.equal((await propose('remove', 'discord:99999')).status, 'no_change');
    assert.equal((await propose('allow', 'slack:UANN', { tools: true })).status, 'no_change');
    for (const bad of ['slack:uann', 'slack:UANN\n', ' slack:UANN', 'discord:1', 'teams:U1', 'UANN', '', null]) assert.equal((await propose('allow', bad)).status, 'bad_request', String(bad));
    assert.equal((await propose('drop', 'discord:99999')).status, 'bad_request');
    await db.query("UPDATE owner_dms SET app = 'A2'");
    assert.equal((await propose('allow', 'discord:99999')).status, 'not_owner');
    assert.equal((await db.query('SELECT 1 FROM people_proposals')).rows.length, 0);
  } finally { await db.close(); }
});

test('a proposal is over when it is late, replaced, or the list, the owner or the restore is another', async () => {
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
    await startPeople(db, { owner: 'discord:12345', app: 'D9', generation: 'g1' });
    assert.equal(await confirm(before.proposal), 'not_owner');
    assert.equal(await confirm(before.proposal, { surface: 'discord', workspace: '', actor: '12345' }), 'over');
    assert.deepEqual([await may('discord:12345'), await may('slack:UOWNER'), await may('discord:99999')], [true, false, false]);
    await startPeople(db, { ...OWNER, generation: 'g1' });
    assert.equal(await may('discord:12345'), false, 'an owner of before is on the list only if they were put there');
  } finally { await db.close(); }
});

test('after a restore only the owner gets in, also when the same programs start again', async () => {
  const { db, may, tools, propose, confirm } = await setup();
  try {
    const open = await propose('allow', 'discord:99999');
    for (let i = 0; i < 2; i += 1) assert.deepEqual(await startPeople(db, { ...OWNER, generation: 'g2', first: { people: ['slack:UANN'], tools: [] } }), { held: true });
    assert.deepEqual([await may('slack:UANN'), await tools('slack:UANN'), await may('slack:UOWNER')], [false, false, true]);
    assert.equal((await propose('allow', 'discord:99999')).status, 'held');
    assert.equal(await confirm(open.proposal), 'held');
  } finally { await db.close(); }
});

test('a program can ask about one person and nothing else; only the gateway proposes; none confirms', async () => {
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
      await denied(own.query("SELECT people_confirm($1, 'slack', 'T1', 'UOWNER')", [proposal]), service);
      if (service !== 'gateway') await denied(own.query("SELECT people_propose('slack', 'T1', 'UOWNER', 'D1', 'allow', 'slack:UEVE', false)"), service);
    }
  } finally { await db.close(); }
});

test('a removal waits for what was let in before it, and the next question is answered no', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const { db, may, propose, confirm } = await setup();
  try {
    const { proposal } = await propose('remove', 'slack:UANN');
    const order = [];
    let removal;
    await db.transaction(async (tx) => {
      assert.equal((await tx.query("SELECT people_may('slack:UANN', false) AS ok")).rows[0].ok, true);
      removal = db.transaction(async (other) => (await other.query("SELECT people_confirm($1, 'slack', 'T1', 'UOWNER') AS s", [proposal])).rows[0].s).then((s) => { order.push(s); });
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
