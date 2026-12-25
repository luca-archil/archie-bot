// On both services, somebody else's answer and a message nobody asked for come from the same bot its owner knows: all of the saved texts, as they
// are at that moment, and what was said in that very place. Checked on what Claude is given in the end. For its owner: worker.test.js.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateUp } from '@archie/db';
import { guestArgv, guestInput } from '../../../packages/provision/src/guest.js';
import { createGuests } from '../src/guests.js';
import { createJoins } from '../src/joins.js';
import { channelOf, createTalk, PRIVATE } from '../src/talk.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const rows = async (sql, params) => (await asService(db, 'worker').query(sql, params)).rows;

const ON = {
  slack: { to: { surface: 'slack', workspaceId: 'T1', channelId: 'C1', threadId: '1.1', via: 'slack:A1' }, link: (u, b) => db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels, guests, joins) VALUES ($1, $2, 'A1', 'T1', 'UB', 'App', 1, true, true, true)", [b, u]), app: 'bot_slack_apps' },
  discord: { to: { surface: 'discord', workspaceId: '', channelId: '31', threadId: '41', via: 'discord:1' }, link: (u, b) => db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, guests, joins) VALUES ($1, $2, '811111111111111111', '811111111111111111', 'App', 1, true, true)", [b, u]), app: 'bot_discord_apps' },
};
const PAIR = 'When asked: When do we ship?\nAnswer like this: On Fridays.';
const OWN = 'When asked: What do we pay?\nAnswer like this: Too much.'; // written there, never allowed for others
const claimOf = (x) => ({ id: x.claim_id, signal: new AbortController().signal, check: async () => {} });
const LANES = {
  'somebody else asks': async ({ guests, userId, botId, to, app }) => {
    await db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text) VALUES ($1, $2, 1, (SELECT guests_rev FROM ${app} WHERE bot_id = $2), $3, 'g1', $4, 'hello there')`, [userId, botId, randomUUID(), JSON.stringify(to)]);
    const g = await guests.take();
    await guests.answer(g, claimOf(g));
  },
  'joining in': async ({ joins, userId, botId, to, app }) => {
    await db.query(`INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, due_at) VALUES ($1, $2, 1, (SELECT joins_rev FROM ${app} WHERE bot_id = $2), $3, $4, now())`, [userId, botId, to.channelId, JSON.stringify(to)]);
    const j = await joins.take();
    await joins.look(j, claimOf(j));
  },
};

for (const [on, { to, link, app }] of Object.entries(ON)) for (const [lane, go] of Object.entries(LANES)) {
  test(`${on}, ${lane}: the saved texts as they are now and that channel's memory, and nothing private`, async () => {
    const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
    const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, display_name, personality, greeting, job, ready_at) VALUES ($1, 'scout', 'Captain', 'Talks like a pirate.', 'Ahoy!', $2, now()) RETURNING id", [userId, `Knows about boats.\n${PAIR}\n${OWN}`]);
    const { rows: [run] } = await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, event) VALUES ($1, $2, 'message', '{}') RETURNING id", [userId, botId]);
    await db.query("INSERT INTO asked_changes (user_id, bot_id, run_id, changes, says, status, expires_at) VALUES ($1, $2, $3, $4, '', 'done', now())", [userId, botId, run.id, { examples: [PAIR] }]);
    await db.query(`DELETE FROM ${app}`); // of the test before
    await link(userId, botId);
    const said = (place, text) => db.query('INSERT INTO talk (user_id, bot_id, place, said, answer) VALUES ($1, $2, $3, $4, $5)', [userId, botId, place, text, `re: ${text}`]);
    await said(PRIVATE, 'my salary is 5');
    await said(channelOf({ ...to, channelId: `${to.channelId}9` }), 'the other room');
    await said(channelOf(to), 'lunch at noon');
    // The same channel id on the other service is another place.
    await said(channelOf({ ...to, surface: on === 'slack' ? 'discord' : 'slack' }), 'the other service');
    const given = [];
    const posted = [];
    const surface = { reply: async (_, text, { last }) => { await last(); posted.push(text); }, listenIn: async () => ({ to, chat: [{ from: 'person 1', text: 'hello there' }], ready: async () => {} }) };
    const o = { rows, talk: createTalk({ rows }), surfaceOf: async () => surface, invited: async () => true, LEASE: "now() + interval '1 minute'", log: () => {},
      provisioner: { guestReply: async (_u, _b, x) => { given.push(`${guestArgv({ bot: x.bot, joining: !!x.chat }).join('\n')}\n${guestInput(x)}`); return { ok: true, reply: 'Arr' }; } } };
    const world = { guests: createGuests(o), joins: createJoins(o), userId, botId, to, app };
    await go(world);
    await db.query("UPDATE bots SET personality = 'Talks like a poet.' WHERE id = $1", [botId]);
    await db.query('DELETE FROM join_looks');
    await go(world);
    assert.equal(posted.length, 2);
    for (const [i, how] of ['pirate', 'poet'].entries()) {
      for (const has of ['You are Captain', `## Personality\n\nTalks like a ${how}.`, 'Ahoy!', 'Knows about boats.', 'lunch at noon', 'hello there']) assert.ok(given[i].includes(has), `${how}: ${has}`);
      const [own, shared] = given[i].split('## Answers for everybody');
      assert.ok(shared.includes(PAIR) && own.includes(OWN) && !shared.includes(OWN), 'the taught answer, and only that one, is for everybody');
      assert.ok(!/salary|other room|other service/.test(given[i]), 'only what was said there');
    }
    assert.ok(!given[1].includes('pirate'), 'not as it was before');
  });
}
