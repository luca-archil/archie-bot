// The owner chats with a bot on archie's own page: with the bot's memory of Slack, a tool that waits for their yes, and nobody else let in.
import assert from 'node:assert/strict';
import { after, before } from 'node:test';
import { createGrants } from '@archie/connectors';
import { startPeople } from '@archie/db';
import { startWorld, until } from './app.js';
import { missing, playIn, scenario, wording } from './pieces.js';

const R = wording.relay;
const needs = ['G', 'C', 'R2'];
const TOOL = { name: 'notebook', url: 'https://tools.example.com/mcp', key: 'e2e-tool-key-123456' };
let w; let page; let bot;
playIn(() => w);
before(async () => {
  if (missing(needs).length) return;
  w = await startWorld({ people: ['slack:U1'], env: { ...R.env, ARCHIE_PEOPLE_LIST: 'database', ARCHIE_PAGE_CHAT: 'on' },
    prepare: (db, slack) => startPeople(db, { owner: 'slack:U1', workspaceId: slack.teamId, app: slack.appId, generation: 'one' }) });
  page = await w.signUp('U1');
  await w.newBot('U1', 'notes', 'Keep my notes');
  bot = (await page.state()).bots.find((b) => b.name === 'notes').id;
}, { timeout: 240_000 });
after(() => w?.close(), { timeout: 60_000 });

const open = () => page.post('/api/chat', { bot });
/** Writes there and waits for an answer that is done. */
async function say(text, expected) {
  const { id } = await page.post('/api/chat/send', { bot, text });
  return until(async () => { const c = await open(); return !c.waiting && c.messages.find((m) => !m.mine && BigInt(m.id) > BigInt(id) && expected.test(m.text)); },
    async () => `${expected} on the page: ${JSON.stringify((await open()).messages)}`);
}

scenario('the owner picks a bot on the page, writes to it and reads the answer there', { needs }, async () => {
  assert.equal((await page.state()).chat, true);
  await open();
  const slack = w.slack.messages.length;
  const answer = await say('hello from my phone', /\S/);
  assert.equal(answer.bot, bot);
  assert.equal((await open()).goesOn, true, 'the next message goes on with that conversation');
  assert.match((await say('/archie list', /notes/)).text, /notes/);
  assert.equal(w.slack.messages.length, slack, 'nothing of it goes to Slack');
  const { rows } = await w.db.query("SELECT status FROM runs WHERE reply_to->>'surface' = 'web'");
  assert.deepEqual(rows, [{ status: 'succeeded' }]);
});

scenario('the owner sends a file on the page: the bot answers, and what was in it is gone', { needs }, async () => {
  const about = { bot, text: 'hello, look at this', files: [{ name: 'plan.txt', type: 'text/plain', size: 11 }] };
  const { id } = await page.post('/api/chat/send', new Blob([`${JSON.stringify(about)}\n`, 'SECRET-PLAN']));
  await until(async () => { const c = await open(); return !c.waiting && c.messages.some((m) => !m.mine && BigInt(m.id) > BigInt(id)); }, 'an answer to the file');
  assert.deepEqual((await open()).messages.find((m) => m.id === id).files.map((f) => f.name), ['plan.txt']);
  await until(async () => !(await w.db.query('SELECT 1 FROM page_files')).rows.length, 'its contents to be deleted');
  const { rows: [run] } = await w.db.query("SELECT status, event->'files'->0->>'name' AS name, runs::text AS whole FROM runs WHERE reply_to->'react'->>'messageId' = $1", [id]);
  assert.deepEqual([run.status, run.name, run.whole.includes('SECRET-PLAN')], ['succeeded', 'plan.txt', false]);
});

scenario('the page and Slack share one bot: what it learned in one it knows in the other', { needs }, async () => {
  await w.say('U1', 'remember that my cat is Miso', /remember that/i);
  await say('what do you remember?', /Miso/);
});

scenario('a tool that writes asks on the page when it was asked there, and goes out once the owner allows it', { needs }, async () => {
  await page.post('/api/connections', TOOL);
  await page.post('/api/connections/enable', { name: TOOL.name, bot: 'notes' });
  const slack = w.slack.messages.length;
  // The stand-in Claude keeps still for a while; the call is made for it, with a grant of its run (as in relay.test.js).
  await page.post('/api/chat/send', { bot, text: 'take 60 seconds' });
  const grant = await until(async () => (await w.db.query(`SELECT g.connection_id AS "connectionId", r.id AS "runId", r.claim_id AS "claimId", r.user_id AS "userId"
    FROM runs r JOIN relay_grants g ON g.run_id = r.id WHERE r.status = 'running' AND r.reply_to->>'surface' = 'web'`)).rows[0], 'a run from the page with a grant');
  const { token } = await createGrants({ db: w.db }).mint({ ...grant, botId: bot });
  const pending = fetch(`${w.origin}${R.at}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'write_note', arguments: { title: 'plan', body: 'buy milk' } } }) }).then((r) => r.json());
  const card = await until(async () => (await open()).messages.findLast((m) => m.buttons.some((b) => b.label === R.allow)), 'a card on the page');
  assert.match(card.text, /buy milk/);
  assert.match(card.look.title, /^Can .+ use write_note on /);
  assert.deepEqual(card.look.box, [{ name: 'title', value: 'plan' }, { name: 'body', value: 'buy milk' }]);
  assert.equal((await open()).doing, 'asks', 'the line under the name says that it waits for them');
  assert.equal(w.providers.tool.calls.length, 0, 'nothing goes out before the yes');
  // Slack can't show it without a sound, so it is asked there only when nobody has answered for a few minutes.
  const { rows: [sent] } = await w.db.query("SELECT id, card_surface FROM tool_approvals WHERE status = 'pending' AND card_ref IS NOT NULL");
  assert.equal(sent.card_surface, 'web');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.equal(w.slack.messages.length, slack, 'not in Slack at once');
  await w.db.query("UPDATE tool_approvals SET card_after = now() - interval '4 minutes' WHERE id = $1", [sent.id]);
  const asked = await until(() => w.slack.messages.slice(slack).find((m) => JSON.stringify(m).includes('buy milk')), 'the same card in Slack');
  assert.match(JSON.stringify(asked), /"button"/);
  await page.post('/api/chat/press', { message: card.id, action: card.buttons.find((b) => b.label === R.allow).action });
  assert.ok(!(await pending).error);
  assert.deepEqual(w.providers.tool.calls.map((c) => c.arguments), [{ title: 'plan', body: 'buy milk' }], 'exactly what was allowed, once');
  const over = await until(async () => { const m = (await open()).messages.find((x) => x.id === card.id); return !m.buttons.length && m; }, 'the card to be closed');
  assert.doesNotMatch(JSON.stringify(over), /buy milk/, 'what was sent is not kept in the chat');
  // The same was asked in their direct messages in Slack, when nobody had answered for a while, and nowhere else. It is over there too.
  const there = await until(() => { const m = w.slack.messages.slice(slack); return m.length && !JSON.stringify(m).includes('buy milk') && m; }, 'the card in Slack to be closed');
  assert.deepEqual(there.map((m) => m.channel), ['DU1'], 'one card, in their own direct messages');
  assert.doesNotMatch(JSON.stringify(there), /"actions"|"button"/, 'nothing to press any more');
});

scenario('Stop on the page ends what the bot is doing, says so there, and the next message is answered', { needs }, async () => {
  const going = await until(async () => { const c = await open(); return c.run && c; }, 'something that goes on');
  const from = Date.now();
  await page.post('/api/chat/stop', { bot, run: going.run });
  await until(async () => { const c = await open(); return c.run !== going.run && c.messages.some((m) => m.text.startsWith('Stopped.')); }, 'the bot to have stopped');
  assert.ok(Date.now() - from < 30_000, 'not when it would have been done anyway');
  const { rows: [run] } = await w.db.query('SELECT status, error FROM runs WHERE id = $1', [going.run]);
  assert.deepEqual(run, { status: 'cancelled', error: 'stopped' });
  assert.equal((await w.db.query('SELECT 1 FROM run_launches WHERE bot_id = $1', [bot])).rows.length, 0, 'nothing of it is left running');
  await say('hello again', /hello again/);
});
