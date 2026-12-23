// The owner's commands for who may use archie: they propose and answer with a link, and to anybody else they are not there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPeople, migrateUp, startPeople } from '@archie/db';
import { createRouter } from '@archie/gateway/router';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

const AT = { slack: { workspaceId: 'T1', id: 'UOWNER', app: 'A1' }, discord: { workspaceId: '', id: '12345', app: 'D9' } };
async function start(t, surface, { people = true, ready = true } = {}) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const { workspaceId, id, app } = AT[surface];
  await startPeople(db, { owner: `${surface}:${id}`, workspaceId, app, generation: 'g1', first: { people: ['slack:UANN', 'discord:77777'], tools: [] } });
  for (const [s, w, who] of [[surface, workspaceId, id], ['slack', 'T1', 'UANN'], ['discord', '', '77777']]) {
    const { rows: [user] } = await db.query("INSERT INTO users (claude_signed_in, sandbox_id) VALUES ($1, $2) RETURNING id", [ready, `s-${s}-${who}`]);
    await db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user.id, s, w, who]);
    if (ready) await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'notes', 'be notes', now())", [user.id]);
  }
  const said = [];
  const put = (how) => async (to, text) => { said.push([how, text]); };
  const surfaces = Object.fromEntries(['slack', 'discord'].map((s) => [s, { appId: AT[s].app, reply: put('reply'), dm: put('dm'), whisper: put('whisper') }]));
  const own = asService(db, 'gateway');
  const route = createRouter({ db: own, surfaces, origin: 'https://archie.example.com', botsOn: true, allowed: createPeople(own).allowed, people });
  let n = 0;
  const incoming = (kind, text, o) => ({ kind, dedupeKey: `k${n += 1}`, surface, workspaceId, externalUserId: id, channelId: 'D1', text, ...(kind === 'message' ? { threadId: 't', private: true } : {}), ...o });
  return {
    db, said,
    route: (kind, text, o) => route(incoming(kind, text, o)),
    slash: async (text, o) => (await route(incoming('command', text, o))).answer,
    typed: async (text, o) => { said.length = 0; await (await route(incoming('message', text, o))).later?.(); return said.at(-1)?.[1]; },
    proposals: async () => (await db.query('SELECT action, person, tools FROM people_proposals')).rows,
  };
}

for (const surface of ['slack', 'discord']) {
  test(`${surface}: the owner proposes in their direct message, typed or as a command, and gets a link; nothing changes yet`, async (t) => {
    const w = await start(t, surface);
    assert.match(await w.slash('people'), /direct message/, 'no direct message seen yet');
    assert.deepEqual(await w.proposals(), []);
    for (const [text, action, person, tools] of [
      ['archie people', 'look', null, false],
      ['/archie allow slack:U0NEW', 'allow', 'slack:U0NEW', false],
      ['archie allow slack:u0new TOOLS', 'allow', 'slack:U0NEW', true],
      ['/allow discord:99999 tools', 'allow', 'discord:99999', true],
      ['archie remove slack:UANN', 'remove', 'slack:UANN', false],
      [`archie remove ${surface === 'slack' ? '<@UANN|ann>' : '<@!77777>'}`, 'remove', surface === 'slack' ? 'slack:UANN' : 'discord:77777', false],
    ]) {
      for (const answer of [await w.typed(text), await w.slash(text.replace(/^\/?(archie )?/, ''))]) {
        assert.match(answer, /^(See who|Let|Take)[^]*https:\/\/archie\.example\.com\/#people=[\da-f-]{36}\n/, text);
        if (person) assert.ok(answer.includes(person), text);
        assert.deepEqual(await w.proposals(), [{ action, person, tools }], text);
      }
    }
    assert.deepEqual((await w.db.query('SELECT person FROM people ORDER BY person')).rows.map((r) => r.person), ['discord:77777', 'slack:UANN']);
    assert.match(await w.slash('allow slack:U0NEW', { channelId: 'C1' }), /direct message/);
    await w.db.query('DELETE FROM people_proposals');
    for (const unclear of ['allow', 'allow ann', 'allow slack:U0NEW too', 'allow slack:U0NEW tools now', 'remove slack:UANN tools', 'remove notes', 'people all']) assert.match(await w.slash(unclear), /^Write \/archie people/, unclear);
    assert.match(await w.slash(`remove ${surface}:${AT[surface].id}`), /always have access/);
    assert.match(await w.slash('remove slack:U0NEW'), /already so/);
    assert.deepEqual(await w.proposals(), []);
    await w.db.query('UPDATE people_policy SET held = true');
    assert.match(await w.slash('remove slack:UANN'), /#people=/, 'while a restored list waits, the owner can still correct it');
    assert.match(await w.slash('people'), /#people=/);
  });

  test(`${surface}: to anybody else, in a channel, or with the switch off, they are no commands`, async (t) => {
    const w = await start(t, surface);
    await w.typed('archie people');
    await w.db.query('DELETE FROM people_proposals');
    const [ann, stranger] = surface === 'slack' ? ['UANN', 'UEVE'] : ['77777', '66666'];
    const unknown = await w.slash('nonsense', { externalUserId: ann });
    for (const text of ['people', 'allow slack:UEVE', 'remove slack:UANN']) {
      assert.equal(await w.slash(text, { externalUserId: ann }), unknown, 'the same as for any word that is no command');
      assert.match(await w.slash(text, { externalUserId: stranger }), /only for people who were invited/);
      assert.equal(await w.typed(`archie ${text}`, { externalUserId: ann }), undefined, 'a message to their bot');
      for (const elsewhere of [{ private: false }, { via: 'discord:own', botId: crypto.randomUUID(), gen: 1 }]) assert.doesNotMatch(await w.typed(`archie ${text}`, elsewhere) ?? '', /#people=/);
    }
    if (surface === 'slack') assert.equal(await w.slash('people', { workspaceId: 'T2' }), await w.slash('nonsense', { workspaceId: 'T2' }));
    assert.doesNotMatch(unknown, /archie (allow|remove|people)/);
    assert.deepEqual(await w.proposals(), []);
    const off = await start(t, surface, { people: false });
    await off.typed('hello');
    assert.equal(await off.slash('people'), await off.slash('nonsense'));
  });
}

test('a message delivered again proposes nothing more', async (t) => {
  const w = await start(t, 'slack');
  const again = { dedupeKey: 'same' };
  assert.match(await w.typed('archie people', again), /#people=/);
  const { rows: [first] } = await w.db.query('SELECT id FROM people_proposals');
  assert.equal(await w.typed('archie people', again), undefined);
  assert.deepEqual((await w.db.query('SELECT id FROM people_proposals')).rows, [first]);
});

test('one request makes one proposal, a slash command or typed, together or late; an old one never replaces a newer one', async (t) => {
  const w = await start(t, 'discord');
  await w.typed('archie people');
  const ids = async () => (await w.db.query('SELECT id FROM people_proposals')).rows.map((r) => r.id);
  const linkOf = (answer) => /#people=([\da-f-]{36})/.exec(answer ?? '')?.[1];
  const once = { dedupeKey: 'slash-1' };
  const first = linkOf(await w.slash('allow discord:99999', once));
  assert.deepEqual([first], await ids());
  assert.equal(linkOf(await w.slash('allow discord:99999', once)), first, 'the same link while it is open');
  const newer = linkOf(await w.slash('remove discord:77777'));
  assert.match(await w.slash('allow discord:99999', once), /already handled/);
  assert.deepEqual(await ids(), [newer]);
  const both = await Promise.all(Array.from({ length: 4 }, () => w.slash('allow discord:88888', { dedupeKey: 'slash-2' })));
  assert.deepEqual([...new Set(both.map(linkOf))], await ids());
  w.said.length = 0;
  const event = { dedupeKey: 'event-1' };
  const typed = await Promise.all(Array.from({ length: 4 }, () => w.route('message', 'archie allow discord:66666', event)));
  for (const r of typed) await r.later?.();
  assert.equal(w.said.length, 1);
  assert.deepEqual([linkOf(w.said[0][1])], await ids());
});

test('taken off between the request and the answer: no answer, and no new try at one', async (t) => {
  const w = await start(t, 'slack');
  const ann = { externalUserId: 'UANN' };
  const off = () => w.db.query("DELETE FROM people WHERE person = 'slack:UANN'");
  const command = await w.route('command', 'list', ann);
  await command.check();
  const { later } = await w.route('message', 'archie list', ann);
  assert.ok(later);
  await off();
  await assert.rejects(command.check());
  await assert.rejects(later());
  assert.deepEqual(w.said, []);
  const refused = await w.route('message', 'archie list', ann);
  await refused.later();
  assert.match(w.said[0][1], /only for people who were invited/, 'being told no is not held back');
});
