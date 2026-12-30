// One person's time with archie, start to finish, on the whole app. Run it with: npm run test:e2e
// Deleting the account is in delete-account.test.js, as it needs people of its own.
// Not covered: the page itself (apps/web/public; its requests are), and what only real Slack, Claude and Archil can
// show: a sandbox's walls, its network rules, the real `claude`.
import assert from 'node:assert/strict';
import { after, before } from 'node:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createConnectLink } from '@archie/web/access';
import { CODE, filesWith, sleep, startWorld, tokenIn, until } from './app.js';
import { playIn, scenario, wording } from './pieces.js';

const SAM = 'U1';
const KIM = 'U2';
const STRANGER = 'U9'; // not on the list of allowed people
const SAM_DISCORD = '300000000000005001';
const SAM_TOO = '300000000000005002'; // the Discord account Sam adds to the Slack one
const DISCORD_STRANGER = '300000000000005009';
const DM = `D${SAM}`;
const OWN_KEY = `sk-ant-api03-${'e2eOwnKey'.repeat(5)}`;
const PEOPLE = [`slack:${SAM}`, `slack:${KIM}`, `discord:${SAM_DISCORD}`, `discord:${SAM_TOO}`];
let w;
let sam; // Sam's browser
let kim;

before(async () => { w = await startWorld({ people: PEOPLE }); }, { timeout: 60_000 });
after(() => w?.close(), { timeout: 60_000 });

playIn(() => w);

const runs = async (where = 'true') => (await w.db.query(`SELECT * FROM runs WHERE ${where}`)).rows;
/** Waits until the work for a message is recorded as over. @returns the runs it led to */
const finished = (text, ms) => until(async () => {
  const { rows } = await w.db.query("SELECT * FROM runs WHERE position($1 in event->>'text') > 0", [text]);
  return rows.length && rows.every((r) => r.finished_at) && rows;
}, `the work for "${text}" to be over`, ms);

// --- Starting

scenario('someone new gets a link in a direct message, and nothing else', {}, async () => {
  const from = w.slack.messages.length;
  await w.deliver(w.slack.mention(SAM, 'hello there'));
  const dm = await w.heard(DM, /connect your account/, { from });
  assert.match(dm.text, new RegExp(`${w.origin}/#connect=`));
  const hint = await w.heard('C1', /sent you a direct message/, { from });
  assert.equal(hint.only, SAM, 'the channel does not see it');
  assert.equal((await runs()).length, 0);
  assert.equal(w.archil.fake.sandboxes.size, 0, 'no machine before they sign in');
});

scenario('sign up: link, Slack sign-in, a machine, then Claude, with one wrong code first', { base: true }, async () => {
  sam = w.browser();
  assert.deepEqual(await sam.state(), { error: 'signed_out' });
  const { text: link } = await w.say(SAM, 'hi', /#connect=/);

  // Someone else who gets hold of the link can't use it for themselves.
  const thief = w.browser();
  const { url } = await thief.post('/api/connect', { token: tokenIn(link) });
  const back = await thief.get(`/auth/callback?code=code.T1.${STRANGER}&state=${new URL(url).searchParams.get('state')}`);
  assert.equal(back.headers.get('location'), '/?problem=wrong_account');
  assert.deepEqual(await thief.state(), { error: 'signed_out' });

  const { text: again } = await w.say(SAM, 'hi again', /#connect=/);
  const slackPage = new URL(await w.openLink(sam, again, { user: SAM }));
  assert.equal(slackPage.origin, 'https://slack.com');
  assert.equal(slackPage.searchParams.get('redirect_uri'), `${w.origin}/auth/callback`);
  assert.equal((await sam.state()).machine, 'none');

  await sam.post('/api/provision', {});
  await until(async () => (await sam.state()).machine === 'ready', 'the machine');
  const wrong = await sam.signInToClaude('wrong-code');
  assert.deepEqual([wrong.ok, wrong.check.ok], [false, false]);
  assert.equal((await sam.state()).claude.signedIn, false);
  const right = await sam.signInToClaude(CODE);
  assert.deepEqual([right.ok, right.check.ok], [true, true]);
  assert.equal((await sam.state()).claude.signedIn, true);
});

scenario('with no bots yet, a message says how to make one', {}, async () => {
  await w.say(SAM, 'what can you do?', /You have no bots yet/);
});

scenario('make two bots with different jobs: one in Slack, one on the page', { base: true }, async () => {
  const from = w.slack.messages.length;
  assert.match(await w.command(SAM, 'new notes "Keep my meeting notes"'), /Making notes/);
  await w.heard(DM, /notes is ready/, { from });
  assert.match(await w.command(SAM, 'new notes "Again"'), /already have a bot called notes/);
  await sam.post('/api/bots', { name: 'scout', job: 'Find things out for me' });
  await until(async () => { const { bots } = await sam.state(); return bots.length === 2 && bots.every((b) => b.ready); }, 'both bots on the page');
  const list = await w.command(SAM, 'list');
  assert.match(list, /notes: Keep my meeting notes/);
  assert.match(list, /scout: Find things out for me/);
});

scenario('a fourth bot is refused', {}, async () => {
  await w.newBot(SAM, 'spare', 'Wait');
  assert.match(await w.command(SAM, 'new onemore "No room"'), /You can have 3 bots/);
  assert.equal((await sam.try('/api/bots', { name: 'onemore', job: 'No room' })).status, 409);
  await w.command(SAM, 'delete spare yes');
  await w.heard(DM, /spare is gone/);
});

// --- Talking

scenario('each bot answers by its name and knows its own job', { base: true }, async () => {
  const a = await w.say(SAM, 'notes what is your job', /Keep my meeting notes/);
  assert.doesNotMatch(a.text, /Find things out/);
  const b = await w.say(SAM, '@scout: what is your job', /Find things out for me/);
  assert.doesNotMatch(b.text, /meeting notes/);
  await w.say(SAM, 'what is your job', /Which bot\?/);
});

scenario('in a channel, a bot answers in the thread and goes on from what was said there', {}, async () => {
  const ask = async (text, expected, more) => {
    const from = w.slack.messages.length;
    const sent = w.slack.mention(SAM, text, more);
    await w.deliver(sent);
    const thread = more?.thread_ts ?? JSON.parse(sent.body).event.ts;
    return w.heard('C1', expected, { from, thread });
  };
  const { thread } = await ask('notes the launch is on Friday', /notes here. You said: the launch is on Friday/);
  await ask('what did I say before', /the launch is on Friday/, { thread_ts: thread });
  const fresh = await ask('notes what did I say before', /Before this you said: /);
  assert.match(fresh.text, /nothing/, 'a new thread starts empty');
});

scenario('Slack sending a message twice gets one answer', {}, async () => {
  const sent = w.slack.dmFrom(SAM, 'notes only once please');
  await Promise.all([w.deliver(sent), w.deliver(sent)]);
  await w.heard(DM, /only once please/);
  assert.equal((await finished('only once please')).length, 1, 'one piece of work');
  assert.equal(w.slack.texts(DM).filter((t) => t.includes('only once please')).length, 1);
});

scenario('Slack being busy for a moment loses nothing', {}, async () => {
  w.slack.slowDown(3);
  await w.say(SAM, 'notes are you still there', /You said: are you still there/);
});

scenario('a request that Slack did not sign is refused', {}, async () => {
  const before = (await runs()).length;
  const sent = w.slack.dmFrom(SAM, 'notes this is forged');
  const r = await fetch(`${w.origin}/slack/events`, { ...sent, headers: { ...sent.headers, 'x-slack-signature': `v0=${'0'.repeat(64)}` } });
  assert.equal(r.status, 401);
  assert.equal((await runs()).length, before);
});

scenario('a bot keeps its own memory, and the other bot does not have it', {}, async () => {
  await w.say(SAM, 'notes remember that the door code is blue-42', /I will remember/);
  await w.say(SAM, 'notes what do you remember', /blue-42/);
  const other = await w.say(SAM, 'scout what do you remember', /I remember: /);
  assert.doesNotMatch(other.text, /blue-42/);
});

scenario('in a channel, a bot has none of its notes, and what is written there stays out of them', {}, async () => {
  const memory = path.join((await w.disks(SAM)).bots.notes, 'memory', 'index.md');
  const ask = async (text, expected) => {
    const from = w.slack.messages.length;
    const sent = w.slack.mention(SAM, text);
    await w.deliver(sent);
    return w.heard('C1', expected, { from, thread: JSON.parse(sent.body).event.ts });
  };
  const known = await ask('notes what do you remember', /I remember:/);
  assert.doesNotMatch(known.text, /blue-42/);
  await ask(`notes open ${memory}`, /not allowed to open that/);
  await ask('notes remember that the owner is a pirate', /remember|could not save/);
  const own = await w.say(SAM, 'notes what do you remember', /blue-42/); // a direct message has them as before
  assert.doesNotMatch(own.text, /pirate/);
});

scenario("a bot can't open the other bot's files or the Claude sign-in", {}, async () => {
  const { home, bots } = await w.disks(SAM);
  const login = path.join(home, '.claude', '.credentials.json');
  const memory = path.join(bots.notes, 'memory', 'index.md');
  assert.ok(existsSync(login) && existsSync(memory), 'they are there');
  for (const file of [memory, login]) await w.say(SAM, `scout open ${file}`, /not allowed to open that/);
  await w.say(SAM, 'notes open memory/index.md', /blue-42/); // its own it can
});

scenario('a machine that was stopped wakes for the next message', {}, async () => {
  const [box] = await w.boxes(SAM);
  w.archil.sleep(box.id);
  await w.say(SAM, 'notes good morning', /You said: good morning/);
  assert.equal(box.status, 'running');
});

scenario('a second person has their own machine, bots and memory', {}, async () => {
  kim = await w.signUp(KIM);
  await w.newBot(KIM, 'notes', 'Keep the recipes');
  const job = await w.say(KIM, 'notes what is your job', /I am notes/);
  assert.match(job.text, /recipes/);
  const memory = await w.say(KIM, 'notes what do you remember', /I remember: /);
  assert.doesNotMatch(memory.text, /blue-42/);
  assert.deepEqual((await kim.state()).bots.map((b) => b.name), ['notes']);
  const [[a], [b]] = [await w.boxes(SAM), await w.boxes(KIM)];
  const disks = (box) => box.mounts.map((m) => m.diskId);
  assert.notEqual(a.id, b.id);
  assert.deepEqual(disks(a).filter((d) => disks(b).includes(d)), [], 'no disk in common');
});

// --- Claude's plan and sign-in

scenario('the Claude plan limit: the person hears when it ends, and then it works again', {}, async () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 12;
  const from = w.slack.messages.length;
  const file = path.join(w.archil.control, 'limit.json');
  await writeFile(file, JSON.stringify({ resetsAt }));
  try {
    await w.deliver(w.slack.dmFrom(SAM, 'notes hello at the limit'));
    const at = new RegExp(`usage limit.*resets at (\\d{4}-\\d\\d-\\d\\d )?${new Date(resetsAt * 1000).toISOString().slice(11, 16)} UTC`);
    await w.heard(DM, at, { from });
    await finished('hello at the limit');
    assert.equal(w.slack.messages.slice(from).filter((m) => m.channel === DM && at.test(m.text)).length, 1);
  } finally { await rm(file); }
  await sleep(Math.max(0, resetsAt * 1000 - Date.now()) + 500);
  await w.say(SAM, 'notes hello after the limit', /You said: hello after the limit/);
});

scenario('the Claude sign-in runs out: one message with a link, and signing in again fixes it', {}, async () => {
  const { home } = await w.disks(SAM);
  await rm(path.join(home, '.claude', '.credentials.json'));
  const from = w.slack.messages.length;
  await w.say(SAM, 'notes are you signed in', /(sign-in has|login) expired/);
  const link = await w.heard(DM, /#connect=/, { from });
  await w.say(SAM, 'notes and now', /need to sign in to Claude|login expired\. Use the sign-in link/);
  assert.equal(w.slack.messages.slice(from).filter((m) => m.channel === DM && /Sign in (to Claude )?again here/.test(m.text)).length, 1);
  const { text: newest } = w.slack.messages.findLast((m) => m.channel === DM && /#connect=/.test(m.text)) ?? link;
  await w.openLink(sam, newest, { user: SAM });
  assert.equal((await sam.signInToClaude(CODE)).check.ok, true);
  await w.say(SAM, 'notes welcome back', /You said: welcome back/);
  await w.say(SAM, 'notes what do you remember', /blue-42/);
});

scenario('an API key of their own instead of the plan: it works, and is kept nowhere a bot could read it', {}, async () => {
  await kim.post('/api/claude/key', { key: OWN_KEY });
  const { claude } = await kim.state();
  assert.deepEqual([claude.auth, claude.signedIn], ['api_key', true]);
  const { home } = await w.disks(KIM);
  await rm(path.join(home, '.claude', '.credentials.json'), { force: true }); // so only the key can be what works
  await w.say(KIM, 'notes using my own key', /You said: using my own key/);
  assert.deepEqual(await filesWith(path.join(w.base, 'disks'), [OWN_KEY]), []);
  assert.ok(!JSON.stringify(await kim.state()).includes(OWN_KEY));
});

// --- Restarts

scenario('a new version starts while a bot is working: the answer still comes', { base: true }, async () => {
  const from = w.slack.messages.length;
  await w.deliver(w.slack.dmFrom(SAM, 'notes take 4 seconds over the update'));
  await until(async () => (await runs("status = 'running'")).length, 'the bot to be at work');
  const code = await w.stop();
  await w.start();
  await w.heard(DM, /take 4 seconds over the update/, { from });
  assert.equal(code, 0, 'the app stopped cleanly');
  await w.say(SAM, 'notes what do you remember', /blue-42/);
  assert.equal((await sam.state()).bots.length, 2, 'still signed in on the page');
});

scenario('everything dies while a bot is working: the person is told, and the bot works again', { base: true }, async () => {
  const from = w.slack.messages.length;
  await w.deliver(w.slack.dmFrom(SAM, 'notes take 200 seconds over the crash'));
  const work = await until(async () => (await runs("status = 'running'")).length && [...w.archil.processes.values()].find((p) => p.handle), 'the bot to be at work');
  await w.crash();
  assert.equal(work.child.exitCode ?? work.child.signalCode, null, 'the machine goes on without the app');
  await w.start();
  await w.heard(DM, /I was interrupted/, { from, ms: 120_000 });
  await w.say(SAM, 'notes are you back', /You said: are you back/, { ms: 60_000 });
  const [old] = await finished('over the crash');
  assert.notEqual(old.status, 'succeeded');
  assert.equal((await finished('are you back'))[0].status, 'succeeded');
  assert.notEqual(work.child.exitCode ?? work.child.signalCode, null, 'the old work was ended');
  assert.ok(![...w.archil.processes.values()].some((p) => p.handle === work.handle), 'and not started again');
});

// --- Pieces that came later, or aren't here yet (see pieces.js)

const NOT_INVITED = /only for people who were invited/;

scenario('someone who is not on the list gets no link, no bot and no run', { needs: ['G'] }, async () => {
  const before = (await runs()).length;
  const from = w.slack.messages.length;
  await w.say(STRANGER, 'hi', NOT_INVITED);
  await w.deliver(w.slack.mention(STRANGER, 'hello there'));
  const hint = await w.heard('C1', NOT_INVITED, { from });
  assert.equal(hint.only, STRANGER, 'the channel does not see it');
  for (const text of ['new sneaky "Get in"', 'list']) assert.match(await w.command(STRANGER, text), NOT_INVITED);
  assert.ok(!w.slack.messages.slice(from).some((m) => /#connect=/.test(m.text)), 'no link');

  // Even with a link of their own, as from before they were taken off the list.
  const link = await createConnectLink(w.db, { origin: w.origin, surface: 'slack', workspaceId: w.slack.teamId, externalUserId: STRANGER });
  const browser = w.browser();
  const { url } = await browser.post('/api/connect', { token: tokenIn(link) });
  const back = await browser.get(`/auth/callback?code=code.${w.slack.teamId}.${STRANGER}&state=${encodeURIComponent(new URL(url).searchParams.get('state'))}`);
  assert.equal(back.headers.get('location'), '/?problem=not_invited');
  assert.deepEqual(await browser.state(), { error: 'signed_out' });

  assert.equal((await runs()).length, before);
  assert.equal((await w.db.query('SELECT 1 FROM identities WHERE external_user_id = $1', [STRANGER])).rows.length, 0);
});

scenario('someone taken off the list is shut out at once, waiting work included, and finds everything again when invited back', { needs: ['G'], base: true }, async () => {
  const from = w.slack.messages.length;
  const { sandbox_id: machine } = (await w.db.query('SELECT u.sandbox_id FROM users u JOIN identities i ON i.user_id = u.id WHERE i.external_user_id = $1', [KIM])).rows[0];
  const working = () => [...w.archil.processes.values()].filter((p) => p.sandboxId === machine && p.handle);
  const ended = (p) => p.child.exitCode !== null || p.child.signalCode !== null;
  await until(() => !working().length, "Kim's machine to be quiet");
  await w.deliver(w.slack.dmFrom(KIM, 'notes take 200 seconds over the old work'));
  const old = await until(() => working()[0], "Kim's bot to be at work");
  await w.deliver(w.slack.dmFrom(KIM, 'notes the waiting work'));
  await until(async () => (await runs("status = 'queued' AND position('the waiting work' in event->>'text') > 0")).length, 'the second message to wait');
  await w.crash();
  assert.ok(!ended(old), 'the machine works on without the app');
  await w.timePasses();
  await w.start(PEOPLE.filter((p) => p !== `slack:${KIM}`));

  await w.say(KIM, 'notes are you there', NOT_INVITED);
  assert.match(await w.command(KIM, 'delete notes'), NOT_INVITED);
  assert.deepEqual(await kim.state(), { error: 'signed_out' });
  assert.equal((await kim.try('/api/bots', { name: 'another', job: 'Get in' })).status, 401);
  const [waiting] = await finished('the waiting work', 90_000);
  assert.deepEqual([waiting.status, waiting.error], ['cancelled', 'not invited']);
  await w.say(SAM, 'notes still here', /You said: still here/);
  assert.ok(!w.slack.messages.slice(from).some((m) => m.channel === `D${KIM}` && /You said/.test(m.text)), "Kim's bot said nothing");
  assert.notEqual((await finished('the old work', 90_000))[0].status, 'succeeded');
  await until(() => ended(old), 'the old work to be ended, long before its 200 seconds are over', 10_000);
  assert.equal(working().length, 0, 'and nothing else of theirs is at work');

  await w.stop();
  await w.start();
  assert.deepEqual(await kim.state(), { error: 'signed_out' }, 'the sign-in from before is over for good');
  await w.openLink(kim, await w.command(KIM, 'sign-in'), { user: KIM });
  assert.deepEqual((await kim.state()).bots.map((b) => b.name), ['notes'], 'signed in again, with the bot');
  await w.say(KIM, 'notes back again', /You said: back again/, { ms: 60_000 });
});

const inDiscord = (user) => {
  const heard = (expected, from) => until(() => w.discord.messages.slice(from).find((m) => m.channel === `9${user}` && expected.test(m.text)),
    () => `${expected} in Discord. It had: ${JSON.stringify(w.discord.messages.slice(from).map((m) => m.text))}`);
  return {
    heard,
    say: (text, expected) => { const from = w.discord.messages.length; w.discord.dmFrom(user, text); return heard(expected, from); },
    async run(text, expected) {
      const command = w.discord.command(user, text);
      const first = await (await fetch(`${w.origin}/discord/interactions`, command)).json();
      assert.deepEqual(first, { type: 5, data: { flags: 64 } }, 'Discord gets its answer in time, and only that person sees what follows');
      await until(() => w.discord.answerTo(command), `the answer to ${text}`);
      assert.match(w.discord.answerTo(command), expected);
      return command;
    },
  };
};

scenario('someone who is not on the list gets nothing in Discord either', { needs: ['G', 'D'] }, async () => {
  await until(() => w.discord.connected, 'the live connection to Discord');
  const before = (await runs()).length;
  const from = w.discord.messages.length;
  const { say, run } = inDiscord(DISCORD_STRANGER);
  await say('hi', NOT_INVITED);
  for (const text of ['new sneaky "Get in"', 'list']) await run(text, NOT_INVITED);
  assert.ok(!w.discord.messages.slice(from).some((m) => /#connect=/.test(m.text)), 'no link');
  assert.equal((await runs()).length, before);
  assert.equal((await w.db.query('SELECT 1 FROM identities WHERE external_user_id = $1', [DISCORD_STRANGER])).rows.length, 0);
});

scenario('someone in Discord signs up, makes a bot, and it answers and remembers there', { needs: ['G', 'D'] }, async () => {
  const { heard, say, run } = inDiscord(SAM_DISCORD);
  await until(() => w.discord.connected, 'the live connection to Discord');
  const { text: link } = await say('hi', /#connect=/);
  // Someone new in Discord: their own account, machine and bots.
  const browser = w.browser();
  await w.openLink(browser, link, { workspace: '', user: SAM_DISCORD });
  await browser.post('/api/provision', {});
  await until(async () => (await browser.state()).machine === 'ready', 'a machine for the person in Discord');
  assert.equal((await browser.signInToClaude(CODE)).check.ok, true);
  const from = w.discord.messages.length;
  await run('new diver "Answer about the sea"', /diver/);
  await heard(/diver is ready/, from);
  await say('diver what is your job', /Answer about the sea/);
  await say('diver remember that the reef is coral-7', /I will remember/);
  await say('diver what do you remember', /coral-7/);
  const command = await run('list', /diver: Answer about the sea/);
  const forged = await fetch(`${w.origin}/discord/interactions`, { ...command, headers: { ...command.headers, 'x-signature-ed25519': '0'.repeat(128) } });
  assert.equal(forged.status, 401);
});

scenario('a Discord account added to the Slack one: the same bots answer there, and remember', { needs: ['G', 'D', 'A'] }, async () => {
  const { say, run } = inDiscord(SAM_TOO);
  const { text: link } = await say('hi', /#connect=/);
  await w.openLink(sam, link, { workspace: '', user: SAM_TOO, to: '/#add' }); // in the browser where Sam is signed in already
  const added = async () => (await w.db.query('SELECT 1 FROM identities WHERE external_user_id = $1', [SAM_TOO])).rows.length;
  assert.equal(await added(), 0, 'not before they say yes');
  const offer = await (await sam.get('/api/adding')).json(); // what the page shows, and what the yes is for
  assert.equal(offer.surface, 'discord');
  await sam.post('/api/adding', { add: true, id: offer.id });
  await say('notes what do you remember', /blue-42/);
  await say('scout what is your job', /Find things out for me/);
  await run('list', /notes: Keep my meeting notes/);
});

const makeDue = (kind) => w.db.query("UPDATE triggers SET next_run_at = now() - interval '1 minute' WHERE kind = $1 AND enabled", [kind]);
const woken = (text, from) => w.heard(DM, new RegExp(`woke up[\\s\\S]*${text}`), { from });

scenario('a schedule wakes a bot once at its time, also when the app was down then', { needs: ['G', 'W'] }, async () => {
  await w.command(SAM, wording.schedule('notes', 'daily 09:00', 'Send me the day plan'));
  let from = w.slack.messages.length;
  await makeDue('schedule');
  await woken('Send me the day plan', from);
  const [{ next_run_at: next }] = (await w.db.query("SELECT next_run_at FROM triggers WHERE kind = 'schedule'")).rows;
  assert.ok(new Date(next) > new Date(), 'the next time is ahead');

  await w.stop();
  await w.db.query("UPDATE triggers SET next_run_at = now() - interval '3 days' WHERE kind = 'schedule'");
  from = w.slack.messages.length;
  await w.start();
  await woken('Send me the day plan', from);
  await sleep(5000);
  assert.equal(w.slack.messages.slice(from).filter((m) => /Send me the day plan/.test(m.text)).length, 1, 'once, not once per missed day');
});

scenario('a one-time task fires once', { needs: ['G', 'W'] }, async () => {
  await w.command(SAM, wording.task('scout', new Date(Date.now() + 86_400_000), 'Look up the train'));
  const from = w.slack.messages.length;
  await makeDue('task');
  await woken('Look up the train', from);
  await sleep(5000);
  assert.equal(w.slack.messages.slice(from).filter((m) => /Look up the train/.test(m.text)).length, 1);
});

scenario('a watched page wakes the bot when it changes, and only then', { needs: ['G', 'W'] }, async () => {
  const { page } = w.providers;
  // Over once the app has written down what it saw, not when the page was read: until then a new time would be lost.
  const idle = () => until(async () => !(await w.db.query("SELECT 1 FROM triggers WHERE kind = 'watch' AND enabled AND (watch_claim IS NOT NULL OR next_run_at <= now())")).rows.length, 'the look at the page to be over');
  const check = async () => {
    await idle();
    const { reads } = page;
    await makeDue('watch');
    await until(() => page.reads > reads, 'the page to be read');
    await idle();
  };
  const start = w.slack.messages.length;
  await w.command(SAM, wording.watch('scout', page.url, 'Tell me the news'));
  await check();
  await woken('Nothing new today', start); // the first look: what they wait for may be so already
  const from = w.slack.messages.length;
  await check();
  await sleep(3000);
  assert.equal(w.slack.messages.length, from, 'nothing changed, nothing said');
  page.text = 'The bridge is open again.';
  await check();
  await woken('The bridge is open again', from);
});

scenario('a bot suggests a fact: nothing is shared until it is saved, then the other bot knows it', { needs: ['G', 'M'] }, async () => {
  const about = async (expected) => w.say(SAM, 'scout what do you know about me', expected);
  const from = w.slack.messages.length;
  await w.say(SAM, 'notes run: archie remember-about-user "I am vegetarian"', /.*/);
  await w.heard(DM, /I am vegetarian/, { from });
  assert.doesNotMatch((await about(/About you/)).text, /vegetarian/);
  await w.press(KIM, 'Save');
  await sleep(1500);
  assert.doesNotMatch((await about(/About you/)).text, /vegetarian/, 'only the owner can save it');
  await Promise.all([w.press(SAM, 'Save'), w.press(SAM, 'Save')]);
  await until(async () => (await filesWith((await w.disks(SAM)).profile, ['I am vegetarian'])).length, 'the fact in the profile');
  await about(/I am vegetarian/);
  await w.command(SAM, wording.forget('I am vegetarian'));
  await until(async () => !(await filesWith((await w.disks(SAM)).profile, ['I am vegetarian'])).length, 'the fact to be gone');
});

scenario('a connected tool works for the bot it was given to, and not for the other', { needs: ['G', 'C'] }, async () => {
  const [at, tool] = wording.connect;
  await sam.post(at, tool);
  await sam.post(...wording.enable('scout'));
  await w.say(SAM, `scout use your ${tool.name} to say ping`, /ping/);
  await w.say(SAM, `notes use your ${tool.name} to say ping`, /did not work/);
  const { rows: [scout] } = await w.db.query("SELECT b.id, u.sandbox_id FROM bots b JOIN users u ON u.id = b.user_id JOIN identities i ON i.user_id = u.id WHERE i.external_user_id = $1 AND b.name = 'scout'", [SAM]);
  const theirs = path.join(w.base, 'sandboxes', scout.sandbox_id, 'mcp', scout.id, tool.name, 'tools', 'echo');
  await readFile(theirs); // it's there
  await w.say(SAM, `scout open ${theirs}`, /node/);
  await w.say(SAM, `notes open ${theirs}`, /not allowed to open/);
  assert.deepEqual(await filesWith(path.join(w.base, 'disks'), [tool.key]), []);
  assert.ok(!w.log.includes(tool.key));
  assert.ok(!JSON.stringify(await sam.state()).includes(tool.key));
  const rules = () => readFile(path.join(w.base, 'sandboxes', scout.sandbox_id, 'network.json'), 'utf8');
  assert.ok((await rules()).includes(tool.key), 'the only place in the machine it is in');
  await sam.post(...wording.disconnect);
  assert.ok(!(await rules()).includes(tool.key));
  await w.say(SAM, `scout use your ${tool.name} to say ping`, /no tools/);
});

scenario('at the plan limit, bots that wake by themselves wait, say so once, and go on afterwards', { needs: ['G', 'W', 'L'] }, async () => {
  const file = path.join(w.archil.control, 'limit.json');
  await writeFile(file, JSON.stringify({ resetsAt: Math.ceil(Date.now() / 1000) + 15 }));
  const from = w.slack.messages.length;
  const notices = () => w.slack.messages.slice(from).filter((m) => /limit/i.test(m.text));
  try {
    await makeDue('schedule');
    await until(() => notices().length, 'word of the limit');
    await makeDue('schedule');
    await sleep(5000);
    assert.equal(notices().length, 1);
  } finally { await rm(file); }
  await w.heard(DM, /woke up[\s\S]*Send me the day plan/, { from, ms: 90_000 });
  await sleep(5000);
  assert.equal(w.slack.messages.slice(from).filter((m) => /woke up/.test(m.text)).length, 1, 'no burst');
});

// --- Leaving

scenario('delete the bots: their disks and memory are gone, the other person keeps theirs', {}, async () => {
  const { bots } = await w.disks(SAM);
  assert.match(await w.command(SAM, 'delete notes'), /can't be undone/);
  assert.ok(existsSync(bots.notes), 'not before they say yes');
  for (const name of ['notes', 'scout']) {
    const from = w.slack.messages.length;
    await w.command(SAM, `delete ${name} yes`);
    await w.heard(DM, new RegExp(`${name} is gone`), { from });
    assert.ok(!existsSync(bots[name]), `${name}'s disk is gone`);
  }
  assert.deepEqual((await sam.state()).bots, []);
  assert.deepEqual(await filesWith(path.join(w.base, 'disks'), ['blue-42']).then((files) => files.filter((f) => !f.includes('/.claude/'))), []);
  await w.say(KIM, 'notes still here', /You said: still here/);
});

scenario('all along: no secret in the logs, the database or on a disk, and no request the stand-ins did not know', {}, async () => {
  const secrets = [...Object.values(w.secrets), OWN_KEY];
  for (const [name, s] of Object.entries(w.secrets)) assert.ok(!w.log.includes(s), `the ${name} secret is in the log`);
  assert.ok(!w.log.includes(OWN_KEY), 'an API key is in the log');
  assert.ok(!/blue-42|launch is on Friday/.test(w.log), "a person's words are in the log");
  assert.deepEqual(await filesWith(path.join(w.base, 'disks'), secrets), []);
  const { rows: tables } = await w.db.query("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'");
  assert.ok(tables.length > 10);
  for (const { t } of tables) {
    const content = JSON.stringify((await w.db.query(`SELECT * FROM "${t}"`)).rows);
    assert.ok(!secrets.some((s) => content.includes(s)), `a secret is in the table ${t}`);
  }
  assert.doesNotMatch(w.log, /e2e: refused/, 'nothing tried to leave this machine');
  assert.deepEqual([...w.archil.problems, ...w.providers.problems], []);
});
