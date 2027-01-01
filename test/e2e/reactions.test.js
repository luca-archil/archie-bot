// A bot reacts to the message it answers, like a person (PR 107): by starting its reply with [react: name] lines. The
// directive lines are taken out of what is posted, at most two are played, only emoji that exist, and a missing permission
// loses the emoji and never the answer. The fake Claude gives a reply exactly as asked: "reply raw: <text>" (\n = new line).
import assert from 'node:assert/strict';
import { after, before } from 'node:test';
import { startWorld, until } from './app.js';
import { playIn, scenario } from './pieces.js';

const SAM = 'U1';
const DIS = '300000000000007001';
const DM = `D${SAM}`;
let w;

before(async () => {
  w = await startWorld({ people: [`slack:${SAM}`, `discord:${DIS}`] });
  await w.signUp(SAM);
  await w.newBot(SAM, 'notes', 'Take notes');
}, { timeout: 180_000 });
after(() => w?.close(), { timeout: 60_000 });
playIn(() => w);

/** Sam writes to the bot; @returns the Slack time-stamp of that message and what the bot said (null: nothing, in the time given) */
async function ask(text, { wait = true } = {}) {
  const from = w.slack.messages.length;
  const request = w.slack.dmFrom(SAM, `notes ${text}`);
  const ts = JSON.parse(request.body).event.ts;
  await w.deliver(request);
  if (!wait) return { ts, from };
  const said = await until(() => w.slack.messages.slice(from).find((m) => m.channel === DM && m.ts !== ts && /\S/.test(m.text) && !/working|thinking/i.test(m.text)), 'an answer');
  return { ts, from, said };
}
const reactedTo = (ts) => w.slack.reactions.filter((r) => r.ts === ts).map((r) => r.name);

scenario('RX1 a bot reacts to the message it answers, and the directive is not part of the answer', {}, async () => {
  const { ts, said } = await ask('reply raw: [react: thumbsup]\\nGot it');
  await until(() => reactedTo(ts).length, 'the reaction');
  assert.deepEqual(reactedTo(ts), ['thumbsup']);
  assert.equal(w.slack.reactions.find((r) => r.ts === ts).channel, DM, 'on the person\'s own message, in the conversation');
  assert.equal(said.text, 'Got it');
});

scenario('RX2 at most two, each once, and only emoji that exist', {}, async () => {
  const { ts, said } = await ask('reply raw: [react: fire]\\n[react: fire]\\n[react: skully]\\n[react: tada]\\n[react: rocket]\\nDone');
  await until(() => reactedTo(ts).length >= 2, 'the reactions');
  await new Promise((r) => { setTimeout(r, 1500); });
  assert.deepEqual(reactedTo(ts), ['fire', 'tada'], 'the repeat and the unknown one do not count, and a third is dropped');
  assert.equal(said.text, 'Done');
  assert.ok(!/react/i.test(said.text), 'no directive text is posted');
});

scenario('RX3 only a reaction: the person is shown the emoji and nothing is empty', {}, async () => {
  const { ts, said } = await ask('reply raw: [react: heart]');
  await until(() => reactedTo(ts).length, 'the reaction');
  assert.deepEqual(reactedTo(ts), ['heart']);
  assert.match(said.text, /❤/);
});

scenario('RX4 a directive that is not at the start is just words', {}, async () => {
  const { ts, said } = await ask('reply raw: Hello there\\n[react: fire]');
  await new Promise((r) => { setTimeout(r, 1500); });
  assert.deepEqual(reactedTo(ts), []);
  assert.match(said.text, /Hello there/);
});

scenario('RX5 an ordinary reply has no reaction, and the note to the bot is never shown to the person', {}, async () => {
  const { ts, said } = await ask('what is your job');
  await new Promise((r) => { setTimeout(r, 1500); });
  assert.deepEqual(reactedTo(ts), []);
  assert.ok(!/archie:|\[react/i.test(said.text), 'the instruction about reacting is not in the answer');
});

scenario('RX6 a Slack app without the reactions permission still answers', {}, async () => {
  const had = [...w.slack.scopes];
  w.slack.scopes = had.filter((s) => s !== 'reactions:write');
  try {
    const { ts, said } = await ask('reply raw: [react: thumbsup]\\nStill here');
    assert.equal(said.text, 'Still here');
    assert.deepEqual(reactedTo(ts), []);
  } finally {
    w.slack.scopes = had;
    // Slack saying no is what this scenario sets up: it is not a problem of the stand-in.
    const list = w.providers.problems;
    for (let i = list.length - 1; i >= 0; i--) if (/reactions\.add: missing_scope/.test(list[i])) list.splice(i, 1);
  }
});

scenario('RX7 Discord: the reaction goes on the person\'s message in the direct message, the answer is clean', { needs: ['D'] }, async () => {
  await until(() => w.discord.connected, 'the live connection to Discord');
  let from = w.discord.messages.length;
  w.discord.dmFrom(DIS, 'hi');
  const link = await until(() => w.discord.messages.slice(from).find((m) => /#connect=/.test(m.text)), 'a link');
  const dis = w.browser();
  await w.openLink(dis, link.text, { workspace: '', user: DIS });
  await dis.post('/api/provision', {});
  await until(async () => (await dis.state()).machine === 'ready', 'a machine');
  await dis.signInToClaude((await import('./app.js')).CODE);
  from = w.discord.messages.length;
  await fetch(`${w.origin}/discord/interactions`, w.discord.command(DIS, 'new owl "Answer about owls"'));
  await until(() => w.discord.messages.slice(from).find((m) => /owl is ready/.test(m.text)), 'the bot');
  from = w.discord.messages.length;
  const id = w.discord.dmFrom(DIS, 'owl reply raw: [react: tada]\\nHooray');
  const answer = await until(() => w.discord.messages.slice(from).find((m) => m.channel === `9${DIS}` && /Hooray/.test(m.text)), 'the answer');
  assert.equal(answer.text, 'Hooray');
  const r = await until(() => w.discord.reactions.find((x) => x.message === id), 'the reaction');
  assert.equal(r.emoji, '🎉');
  assert.equal(r.channel, `9${DIS}`);
  const own = w.discord.dmFrom(DIS, 'owl reply raw: [react: party_owl]\\nHoot');
  assert.equal((await until(() => w.discord.reactions.find((x) => x.message === own), 'the server\'s own emoji')).emoji, 'party_owl:77');
});

scenario('RX8 an emoji that does not exist and the bot\'s correction of it: neither is in the answer', {}, async () => {
  const { ts, said } = await ask('reply raw: [react: wavy_hand]\\nNot in list. Use smile\\n[react: smile]\\nHey!');
  await until(() => reactedTo(ts).length, 'the reaction');
  assert.deepEqual(reactedTo(ts), ['smile']);
  assert.equal(said.text, 'Hey!');
});
