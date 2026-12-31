// Who may use archie, kept in the database (migration 0029).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPeople, migrateUp, startPeople } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

const OWNER = { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1' };
const who = (person) => { const [surface, externalUserId] = person.split(':'); return { surface, externalUserId }; };
const [STATE, PROOF] = ['a'.repeat(64), 'b'.repeat(64)];
/** Who is on the list as shown, and whether they may connect tools. */
const brief = (list) => list.map((p) => [p.person, p.tools]);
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

/** One archie account with these chat accounts: [person, name, workspace]. */
async function person(db, called, accounts) {
  const id = crypto.randomUUID();
  await db.query('INSERT INTO users (id, display_name) VALUES ($1, $2)', [id, called]);
  for (const [i, [who_, name = null, workspace = who_.startsWith('slack:') ? 'T1' : '']] of accounts.entries()) {
    const { surface, externalUserId } = who(who_);
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id, name, created_at) VALUES ($1, $2, $3, $4, $5, now() - interval '1 minute' + $6 * interval '1 second')", [id, surface, workspace, externalUserId, name, i]);
  }
  return id;
}
const signIn = (db, user, by, hash = crypto.randomUUID()) => db.query("INSERT INTO web_sessions (id_hash, user_id, expires_at, opened_by) VALUES ($1, $2, now() + interval '30 days', $3)", [hash, user, by]);
/** A sign-in of theirs that is good now: the one there is, or a new one. */
const signedIn = async (db, user) => {
  const good = async () => (await db.query('SELECT id_hash FROM web_sessions WHERE user_id = $1 AND web_session_lives(id_hash) ORDER BY created_at DESC LIMIT 1', [user])).rows[0]?.id_hash;
  if (!await good()) await signIn(db, user, (await db.query("SELECT surface || ':' || external_user_id AS p FROM identities WHERE user_id = $1 AND surface <> 'web' ORDER BY created_at LIMIT 1", [user])).rows[0].p);
  return good();
};
const sessions = async (db) => (await db.query('SELECT opened_by FROM web_sessions ORDER BY 1')).rows.map((r) => r.opened_by);

test('a person is one entry with all their chat accounts: letting them in and taking them off covers every one', async () => {
  const { db, may, tools, propose, confirm } = await setup();
  try {
    const sam = await person(db, 'Sam', [['slack:USAM', 'Sam S'], ['discord:77777', 'sam_d']]);
    for (const p of ['slack:USAM', 'discord:77777']) assert.equal(await may(p), false, 'linked, but not let in');
    assert.equal(await confirm((await propose('allow', 'discord:77777', { tools: true })).proposal), 'done');
    assert.deepEqual([await may('slack:USAM'), await tools('slack:USAM'), await may('discord:77777')], [true, true, true]);
    assert.equal((await propose('allow', 'slack:USAM', { tools: true })).status, 'no_change', 'by their other account they are in already');
    // The list has them once, with the names; somebody who never signed in has none.
    const { proposal } = await propose('look');
    const web = asService(db, 'web');
    await web.query('SELECT * FROM people_start($1, $2)', [proposal, STATE]);
    await web.query('SELECT * FROM people_signed($1, $2, $3, $4, $5)', [STATE, 'slack', 'T1', 'UOWNER', PROOF]);
    const { rows: [{ list }] } = await web.query('SELECT * FROM people_shown($1, $2)', [proposal, PROOF]);
    assert.deepEqual(list, [
      { person: 'slack:UOWNER', tools: true, owner: true, name: 'o', accounts: [{ surface: 'slack', id: 'UOWNER', name: null }] },
      { person: 'discord:12345', tools: false, owner: false, name: null, accounts: [{ surface: 'discord', id: '12345', name: null }] },
      { person: 'discord:77777', tools: true, owner: false, name: 'Sam', accounts: [{ surface: 'slack', id: 'USAM', name: 'Sam S' }, { surface: 'discord', id: '77777', name: 'sam_d' }] },
      { person: 'slack:UANN', tools: true, owner: false, name: null, accounts: [{ surface: 'slack', id: 'UANN', name: null }] },
    ]);
    // Their tools go away for both, whichever account is named.
    assert.equal(await confirm((await propose('allow', 'slack:USAM')).proposal), 'done');
    assert.deepEqual([await may('discord:77777'), await tools('discord:77777'), await tools('slack:USAM')], [true, false, false]);
    assert.deepEqual((await db.query("SELECT person FROM people WHERE person IN ('slack:USAM', 'discord:77777')")).rows, [{ person: 'slack:USAM' }]);
    // Taken off by the account that is not the one on the list: both are out, and signed out everywhere. Nobody else is.
    await signIn(db, sam, 'slack:USAM');
    await signIn(db, sam, 'discord:77777');
    await signIn(db, (await db.query("SELECT user_id AS id FROM identities WHERE external_user_id = 'UOWNER'")).rows[0].id, 'slack:UOWNER');
    assert.equal(await confirm((await propose('remove', 'discord:77777')).proposal), 'done');
    for (const p of ['slack:USAM', 'discord:77777']) assert.equal(await may(p), false, p);
    assert.deepEqual(await sessions(db), ['slack:UOWNER']);
    assert.equal(await may('slack:UANN'), true);
  } finally { await db.close(); }
});

test('the owner is one person with both accounts: each may do everything, and neither can be let in or taken off', async () => {
  const { db, may, tools, propose, confirm } = await setup();
  try {
    const { rows: [{ user_id: owner }] } = await db.query("SELECT user_id FROM identities WHERE external_user_id = 'UOWNER'");
    // discord:12345 is on the list by itself, from before it was linked.
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id, name) VALUES ($1, 'discord', '', '12345', 'olive')", [owner]);
    assert.deepEqual([await may('discord:12345'), await tools('discord:12345')], [true, true]);
    for (const action of ['allow', 'remove']) assert.equal((await propose(action, 'discord:12345')).status, 'owner');
    const web = asService(db, 'web');
    // From Discord it works too, in archie's own direct message there and nowhere else.
    const there = { surface: 'discord', workspace: '', actor: '12345', channel: 'D9' };
    assert.equal((await propose('look', null, there)).status, 'elsewhere');
    await db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'discord', '', '12345', 'D9', 'DAPP')", [owner]);
    assert.equal((await propose('look', null, { ...there, channel: 'D8' })).status, 'elsewhere');
    const { proposal } = await propose('look', null, there);
    // Signed in already, the owner sees the list at once: one entry for them. Nobody else does, and it changes nothing.
    const { rows: [seen] } = await web.query('SELECT * FROM people_look($1, $2)', [proposal, owner]);
    assert.deepEqual(brief(seen.list), [['slack:UOWNER', true], ['slack:UANN', true]]);
    assert.deepEqual(seen.list[0].accounts.map((a) => [a.surface, a.name]), [['slack', null], ['discord', 'olive']]);
    const ann = await person(db, 'Ann', [['slack:UANN']]);
    assert.equal((await web.query('SELECT * FROM people_look($1, $2)', [proposal, ann])).rows.length, 0);
    assert.deepEqual((await web.query('SELECT people_recorded($1) AS mine, people_recorded($2) AS theirs', [owner, ann])).rows, [{ mine: 'slack:UOWNER', theirs: null }]);
    const change = (await propose('allow', 'discord:99999', there)).proposal;
    assert.equal((await web.query('SELECT * FROM people_look($1, $2)', [change, owner])).rows.length, 0, 'a change takes the sign-in');
    assert.equal(await confirm(change, there), 'done', 'which may be with either account');
    // An account linked to the owner after it was asked about is no longer one to take off.
    const late = (await propose('remove', 'discord:99999')).proposal;
    await db.query("DELETE FROM identities WHERE external_user_id = '12345'");
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', '99999')", [owner]);
    assert.equal(await confirm(late), 'over');
    // After a restore only the account on record counts: the backup's links are part of what the owner has yet to confirm.
    await signIn(db, owner, 'slack:UOWNER');
    await startPeople(db, { ...OWNER, generation: 'g2' });
    assert.deepEqual([await may('slack:UOWNER'), await may('discord:99999')], [true, false]);
    assert.deepEqual(await sessions(db), [], 'and everybody signs in again');
    assert.equal((await propose('look', null, { ...there, actor: '99999' })).status, 'not_owner');
    const again = (await propose('look')).proposal;
    assert.equal((await web.query('SELECT * FROM people_look($1, $2)', [again, owner])).rows.length, 0);
    assert.equal(await confirm(again, { ...there, actor: '99999' }), 'not_owner');
    assert.equal(await confirm((await propose('look')).proposal), 'done');
    assert.equal(await may('discord:99999'), true);
  } finally { await db.close(); }
});

test('a disconnected account is out at once and the person stays; the owner\'s account on record and the last one stay connected', async () => {
  const { db, may, tools } = await setup();
  try {
    const web = asService(db, 'web');
    const off = async (user, surface, workspace, id) => (await web.query('SELECT account_disconnect($1, $2, $3, $4) AS s', [await signedIn(db, user), surface, workspace, id])).rows[0].s;
    const ann = await person(db, 'Ann', [['slack:UANN'], ['discord:55555']]);
    const bob = await person(db, 'Bob', [['slack:UBOB']]);
    assert.equal(await off(bob, 'slack', 'T1', 'UBOB'), 'sign_in_again', 'not on the list');
    await db.query("INSERT INTO people (person) VALUES ('slack:UBOB')");
    await signIn(db, ann, 'slack:UANN');
    await signIn(db, ann, 'discord:55555');
    const home = { surface: 'slack', workspaceId: 'T1', externalUserId: 'UANN' };
    await db.query("INSERT INTO bots (user_id, name, job, home_channel) VALUES ($1, 'b', 'j', $2)", [ann, JSON.stringify(home)]);
    await db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'slack', 'T1', 'UANN', 'D5', 'A1')", [ann]);
    assert.equal(await off(bob, 'slack', 'T1', 'UANN'), 'over', 'only their own');
    assert.equal(await off(bob, 'slack', 'T1', 'UBOB'), 'last_account');
    // The list had her by her Slack account: her place on it stays with her.
    assert.equal(await off(ann, 'slack', 'T1', 'UANN'), 'done');
    assert.deepEqual([await may('slack:UANN'), await may('discord:55555'), await tools('discord:55555')], [false, true, true]);
    assert.deepEqual(await sessions(db), ['discord:55555', 'slack:UBOB']);
    assert.equal((await db.query('SELECT 1 FROM owner_dms WHERE user_id = $1', [ann])).rows.length, 0);
    assert.deepEqual((await db.query('SELECT home_channel AS home FROM bots WHERE user_id = $1', [ann])).rows[0].home, { surface: 'discord', workspaceId: '', externalUserId: '55555' });
    assert.deepEqual((await db.query("SELECT action, person, by_owner FROM people_changes ORDER BY revision DESC LIMIT 1")).rows, [{ action: 'disconnect', person: 'slack:UANN', by_owner: 'discord:55555' }]);
    assert.equal(await off(ann, 'discord', '', '55555'), 'last_account');
    const { rows: [{ user_id: owner }] } = await db.query("SELECT user_id FROM identities WHERE external_user_id = 'UOWNER'");
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'web', '', $2)", [owner, owner]);
    assert.equal(await off(owner, 'web', '', owner), 'over', 'archie\'s own page is no chat account');
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', '12345')", [owner]);
    assert.equal(await off(owner, 'slack', 'T1', 'UOWNER'), 'owner_account');
    // The owner's other account does not stay on the list by itself.
    assert.equal(await off(owner, 'discord', '', '12345'), 'done');
    assert.equal(await may('discord:12345'), false);
  } finally { await db.close(); }
});

test('a session that was in use while it was ended stays over, also when the person is let in or the account connected again', async () => {
  const { db, propose, confirm } = await setup();
  try {
    const web = asService(db, 'web');
    const ann = await person(db, 'Ann', [['slack:UANN'], ['discord:55555']]);
    for (const by of ['slack:UANN', 'discord:55555']) await signIn(db, ann, by);
    const lives = async () => (await web.query('SELECT s.opened_by AS by FROM web_sessions s WHERE web_session_lives(s.id_hash) ORDER BY 1')).rows.map((r) => r.by);
    // Its row was locked, so what ended it could not delete it: here it is put back as it was.
    const during = async (change) => {
      const { rows } = await db.query('SELECT id_hash, user_id, created_at::text AS created, expires_at::text AS expires, opened_by FROM web_sessions');
      await change();
      for (const r of rows) await db.query('INSERT INTO web_sessions (id_hash, user_id, created_at, expires_at, opened_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING', [r.id_hash, r.user_id, r.created, r.expires, r.opened_by]);
    };
    assert.deepEqual(await lives(), ['discord:55555', 'slack:UANN']);
    await during(async () => assert.equal((await web.query("SELECT account_disconnect((SELECT id_hash FROM web_sessions WHERE opened_by = 'slack:UANN'), 'discord', '', '55555') AS s")).rows[0].s, 'done'));
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', '55555')", [ann]);
    assert.deepEqual(await lives(), ['slack:UANN'], 'connected again');
    await during(async () => assert.equal(await confirm((await propose('remove', 'discord:55555')).proposal), 'done'));
    assert.equal(await confirm((await propose('allow', 'slack:UANN')).proposal), 'done');
    assert.deepEqual(await lives(), [], 'let in again');
    const off = async () => (await web.query("SELECT account_disconnect((SELECT id_hash FROM web_sessions WHERE opened_by = 'slack:UANN'), 'discord', '', '55555') AS s")).rows[0].s;
    assert.equal(await off(), 'sign_in_again', 'and it changes no account');
    await db.query('DELETE FROM web_sessions');
    await signIn(db, ann, 'slack:UANN');
    assert.deepEqual(await lives(), ['slack:UANN'], 'a new sign-in counts');
    await db.query("UPDATE identities SET created_at = created_at - interval '1 day'");
    await db.query("UPDATE web_sessions SET created_at = created_at - interval '3 hours'");
    await db.query("UPDATE people_changes SET at = at - interval '1 day'");
    assert.deepEqual([await lives(), await off()], [['slack:UANN'], 'sign_in_again'], 'an old one is good to look, not to change accounts');
  } finally { await db.close(); }
});

test('the owner\'s yes is for the chat accounts that were shown: one linked or disconnected since ends it', async () => {
  const { db, may, tools, propose } = await setup();
  try {
    const web = asService(db, 'web');
    const signed = async (id) => {
      await web.query('SELECT * FROM people_start($1, $2)', [id, STATE]);
      return (await web.query("SELECT status FROM people_signed($1, 'slack', 'T1', 'UOWNER', $2)", [STATE, PROOF])).rows[0].status;
    };
    const shown = async (id) => (await web.query('SELECT asked FROM people_shown($1, $2)', [id, PROOF])).rows[0]?.asked.accounts.length;
    const yes = async (id) => (await web.query('SELECT people_confirm($1, $2) AS s', [id, PROOF])).rows[0].s;
    const ann = await person(db, 'Ann', [['slack:UANN']]); // may connect tools
    const { proposal } = await propose('allow', 'discord:55555');
    assert.deepEqual([await signed(proposal), await shown(proposal)], ['signed', 1]);
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', '55555')", [ann]);
    assert.deepEqual([await shown(proposal), await yes(proposal), await tools('slack:UANN')], [undefined, 'over', true]);
    // Signed in for once more, it is shown as it is now, and that counts.
    assert.deepEqual([await signed(proposal), await shown(proposal), await yes(proposal)], ['signed', 2, 'done']);
    assert.deepEqual([await may('slack:UANN'), await tools('slack:UANN')], [true, false]);
    // The owner's yes also ends with the account it was given with, once that one is no longer theirs.
    const { rows: [{ user_id: owner }] } = await db.query("SELECT user_id FROM identities WHERE external_user_id = 'UOWNER'");
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', '777')", [owner]);
    const { proposal: last } = await propose('remove', 'slack:UANN');
    await web.query('SELECT * FROM people_start($1, $2)', [last, STATE]);
    assert.equal((await web.query("SELECT status FROM people_signed($1, 'discord', '', '777', $2)", [STATE, PROOF])).rows[0].status, 'signed');
    assert.equal(await shown(last), 2);
    await db.query("DELETE FROM identities WHERE external_user_id = '777'");
    assert.deepEqual([await shown(last), await yes(last), await may('slack:UANN')], [undefined, 'over', true]);
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', '777')", [owner]);
    assert.deepEqual([await shown(last), await yes(last), await may('slack:UANN')], [undefined, 'over', true], 'linked again, the old sign-in stays over');
  } finally { await db.close(); }
});

test('a sign-out comes before the yes its session vouched for, or after all of it', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const { db, may, propose } = await setup();
  try {
    const { rows: [{ user_id: owner }] } = await db.query("SELECT user_id FROM identities WHERE external_user_id = 'UOWNER'");
    const ready = async () => {
      const { proposal } = await propose('remove', 'slack:UANN');
      const session = await signedIn(db, owner);
      await db.query('SELECT * FROM people_start($1, $2)', [proposal, STATE]);
      await db.query("SELECT status FROM people_signed($1, 'slack', 'T1', 'UOWNER', $2)", [STATE, PROOF]);
      await db.query('SELECT people_vouched($1, $2, $3)', [proposal, PROOF, session]);
      return { session, yes: async (on) => (await on.query('SELECT people_confirm($1, $2) AS s', [proposal, PROOF])).rows[0].s };
    };
    const wait = () => new Promise((r) => { setTimeout(r, 300); });
    // The sign-out is first: the yes waits for it, and is over.
    let { session, yes } = await ready();
    let other;
    await db.transaction(async (tx) => {
      await tx.query('DELETE FROM web_sessions WHERE id_hash = $1', [session]);
      other = db.transaction(yes);
      await wait();
    });
    assert.deepEqual([await other, await may('slack:UANN')], ['over', true]);
    // The yes is first: the sign-out waits until it is written.
    ({ session, yes } = await ready());
    const order = [];
    await db.transaction(async (tx) => {
      assert.equal(await yes(tx), 'done');
      other = db.transaction((o) => o.query('DELETE FROM web_sessions WHERE id_hash = $1', [session])).then(() => { order.push('signed out'); });
      await wait();
      order.push('written');
    });
    await other;
    assert.deepEqual([order, await may('slack:UANN')], [['written', 'signed out'], false]);
  } finally { await db.close(); }
});

test('an account with an empty archie of its own moves over; one where anything was made does not', async () => {
  const { db, may } = await setup();
  try {
    const web = asService(db, 'web');
    const move = async (user, surface, workspace, id, go = true) => (await web.query('SELECT account_move($1, $2, $3, $4, $5, $6) AS s', [await signedIn(db, user), surface, workspace, id, 'dee', go])).rows[0].s;
    const ann = await person(db, 'Ann', [['slack:UANN']]);
    const dee = await person(db, 'Dee', [['discord:55555']]);
    await signIn(db, dee, 'discord:55555');
    assert.equal(await move(ann, 'discord', '', '88888'), 'over', 'nobody\'s');
    assert.equal(await move(ann, 'slack', 'T1', 'UOWNER'), 'over', 'she has one there');
    assert.equal(await move(dee, 'slack', 'T1', 'UX', false), 'sign_in_again', 'not on the list');
    assert.equal(await move(await person(db, 'Bob', [['discord:12345']]), 'slack', 'T1', 'UOWNER', false), 'owner_account', 'the owner\'s archie is nobody else\'s to take');
    await db.query("INSERT INTO bots (user_id, name, job, deleted_at) VALUES ($1, 'b', 'j', now())", [dee]);
    assert.equal(await move(ann, 'discord', '', '55555'), 'not_empty', 'also with a deleted bot');
    await db.query('DELETE FROM bots WHERE user_id = $1', [dee]);
    for (const column of ['home_disk_id', 'profile_disk_id', 'sandbox_id']) {
      await db.query(`UPDATE users SET ${column} = 'x' WHERE id = $1`, [dee]);
      assert.equal(await move(ann, 'discord', '', '55555'), 'not_empty', column);
      await db.query(`UPDATE users SET ${column} = NULL WHERE id = $1`, [dee]);
    }
    assert.equal(await move(ann, 'discord', '', '55555', false), 'can');
    assert.equal(await may('discord:55555'), false, 'asking changes nothing');
    assert.equal(await move(ann, 'discord', '', '55555'), 'done');
    assert.equal(await may('discord:55555'), true, 'it comes with her');
    assert.deepEqual((await db.query("SELECT user_id AS u, name FROM identities WHERE external_user_id = '55555'")).rows, [{ u: ann, name: 'dee' }]);
    assert.equal((await db.query('SELECT 1 FROM users WHERE id = $1', [dee])).rows.length, 0);
    assert.deepEqual(await sessions(db), ['discord:12345', 'slack:UANN']);
    // Only web may do either, and nobody may write the list.
    for (const program of ['gateway', 'worker']) await denied(asService(db, program).query("SELECT account_move('x', 'slack', 'T1', 'UX', '', true)"), program);
    for (const program of ['gateway', 'worker']) await denied(asService(db, program).query("SELECT account_disconnect('x', 'slack', 'T1', 'UANN')"), program);
    for (const call of ["people_owners('slack:UANN', NULL)", "people_same('slack:UANN')", "people_entry('slack:UANN', true, false)", 'people_listed()', "web_session_sure('x')"]) await denied(web.query(`SELECT ${call}`), call);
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
    await db.query('UPDATE people_proposals SET proof_hash = $1, signed_as = $2, signed_workspace = $3', [PROOF, 'slack:UOWNER', 'T1']);
    const { rows: [shown] } = await asService(db, 'web').query('SELECT * FROM people_shown($1, $2)', [seen.proposal, PROOF]);
    assert.deepEqual([shown.held, brief(shown.list)], [true, [['slack:UOWNER', true], ['slack:UANN', true]]]);
    assert.equal(await confirm((await propose('allow', 'slack:UANN')).proposal), 'done');
    await out('tools taken away');
    assert.equal(await confirm((await propose('allow', 'discord:99999')).proposal), 'done');
    await out('somebody added');
    assert.equal(await may('discord:99999'), false);
    // A confirmation of the list as it was before those changes ends nothing.
    await db.query("INSERT INTO people_proposals (revision, action, tools, expires_at, delivery, proof_hash, signed_as, signed_workspace) SELECT revision - 1, 'look', false, now() + interval '1 hour', 'old', $1, owner, owner_workspace FROM people_policy", [PROOF]);
    const { rows: [old] } = await db.query("SELECT id FROM people_proposals WHERE delivery = 'old'");
    assert.equal((await asService(db, 'web').query('SELECT people_confirm($1, $2) AS s', [old.id, PROOF])).rows[0].s, 'over');
    await out('an older list confirmed');
    assert.equal(await confirm((await propose('look', null)).proposal), 'done');
    assert.deepEqual([await held(), await may('slack:UANN'), await tools('slack:UANN'), await may('discord:99999'), await may('discord:12345')], [false, true, false, true, false]);
  } finally { await db.close(); }
});

test('on archie\'s own page only the owner\'s account counts, also while the list is held, and it ends with the owner', async () => {
  const { db, may, tools, propose } = await setup();
  try {
    const { rows: [{ user_id: owner }] } = await db.query("SELECT user_id FROM identities WHERE external_user_id = 'UOWNER'");
    const { rows: [ann] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const link = (user, surface, id, at = '') => db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user, surface, at, id]);
    await link(ann.id, 'slack', 'UANN', 'T1');
    assert.equal(await may(`web:${owner}`), false, 'nothing is linked yet');
    await link(owner, 'web', owner);
    await link(ann.id, 'web', ann.id);
    const asked = async () => Promise.all([`web:${owner}`, `web:${ann.id}`, 'web:UOWNER', 'web:', 'web', `Web:${owner}`].map(may));
    const only = [true, false, false, false, false, false];
    assert.deepEqual(await asked(), only);
    assert.equal(await tools(`web:${owner}`), true);
    assert.equal(await tools(`web:${ann.id}`), false, 'Ann may connect tools, but not from there');
    assert.equal(await may(`discord:${owner}`), false, 'the same id elsewhere is somebody else');
    assert.equal((await propose('allow', `web:${ann.id}`)).status, 'bad_request');
    await db.query('UPDATE people_policy SET held = true');
    assert.deepEqual(await asked(), only);
    // The same id in another workspace is not the owner's account.
    await db.query("UPDATE people_policy SET owner_workspace = 'T2'");
    assert.equal(await may(`web:${owner}`), false);
    await db.query("UPDATE people_policy SET owner_workspace = 'T1', owner = 'slack:UANN'");
    assert.deepEqual(await asked(), [false, true, false, false, false, false], 'another owner');
    await db.query('DELETE FROM people_policy');
    assert.deepEqual(await asked(), Array(6).fill(false));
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
    await db.query("UPDATE people_proposals SET proof_hash = $1, about = people_same(person), signed_as = 'slack:UOWNER', signed_workspace = 'T1'", [PROOF]);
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
    const { list, asked, ...rest } = await shown(proposal, proof);
    assert.deepEqual(rest, { action: 'allow', person: 'discord:99999', tools: true, held: false, owner: 'slack:UOWNER' });
    assert.deepEqual(brief(list), [['slack:UOWNER', true], ['discord:12345', false], ['slack:UANN', true]]);
    assert.deepEqual([asked.person, asked.accounts], ['discord:99999', [{ surface: 'discord', id: '99999', name: null }]]);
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

test('every program may ask who has no limit of bots: only the owner, by whichever account they use', async () => {
  const { db } = await setup();
  try {
    const { rows: [{ user_id: user }] } = await db.query("SELECT user_id FROM identities WHERE external_user_id = 'UOWNER'");
    const { rows: [{ id: other }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const free = async (service, id) => (await asService(db, service).query('SELECT bots_unlimited($1) AS yes', [id])).rows[0].yes;
    for (const service of ['gateway', 'web', 'worker']) assert.deepEqual([await free(service, user), await free(service, other), await free(service, null)], [true, false, false], service);
    await db.query("UPDATE people_policy SET owner_workspace = 'T2'");
    assert.equal(await free('worker', user), false, 'the same id in another workspace is somebody else');
    await db.query('DELETE FROM people_policy');
    assert.equal(await free('worker', user), false, 'with no owner on record nobody is');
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
