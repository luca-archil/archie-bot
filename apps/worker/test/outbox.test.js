// Suggestions from a run to the person's profile disk: the real store, database and provisioner, with a fake chat
// service and the fake Archil.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { createMemoryStore } from '@archie/memory';
import { createLocalLocks, createPgStore, createProvisioner } from '@archie/provision';
import { createFakeArchil } from '../../../packages/provision/src/fake-archil.js';
import { openTestDb } from '../../../packages/db/test/helpers.js';
import createOutboxStep from '../src/steps/outbox.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const rows = async (sql, params) => (await db.query(sql, params)).rows;
const until = async (ok) => { for (let i = 0; i < 300; i++) { const v = await ok(); if (v) return v; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error('never happened'); };
let n = 0;

async function start({ allowed = () => true, profileWrites = true } = {}) {
  await rows('DELETE FROM users');
  const api = createFakeArchil({});
  const { imageId } = await api.buildImage({ dockerfile: 'FROM node:22-bookworm\n' });
  const provisioner = createProvisioner({ api, store: createPgStore(db), imageId });
  const cards = [];
  const logged = [];
  const chat = { broken: false };
  const slack = { name: 'slack', card: async (to, text, buttons, o) => { await chat.wait?.(); if (chat.wait) await o.check(); if (chat.broken) throw new Error('down'); cards.push({ to, text, buttons }); return { channelId: 'D', messageId: '1' }; } };
  const step = createOutboxStep({ db, surfaces: { slack }, provisioner, allowed, profileWrites, log: (e, f) => logged.push(`${e} ${JSON.stringify(f)}`) });
  async function person() {
    const who = `U${++n}`;
    const [{ id: user }] = await rows('INSERT INTO users DEFAULT VALUES RETURNING id');
    await rows("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [user, who]);
    const [{ id: bot }] = await rows("INSERT INTO bots (user_id, name) VALUES ($1, 'notes') RETURNING id", [user]);
    await provisioner.provisionUser(user);
    const [{ profile_disk_id: disk }] = await rows('SELECT profile_disk_id FROM users WHERE id = $1', [user]);
    const run = { id: `run-${who}`, user_id: user, bot_id: bot, to: { surface: 'slack', workspaceId: 'T1', channelId: 'C1' } };
    return { who, user, bot, run, disk, shown: () => api.disks.get(disk)?.files?.get('profile/index.md') };
  }
  return { api, imageId, provisioner, cards, logged, chat, step, person, store: createMemoryStore(db) };
}
const idOf = (card) => card.buttons[0].action.split(':')[2];

test('a suggestion reaches only its own person, privately; saved, it is on their disk before the next run; forgotten, it is gone', async () => {
  const w = await start();
  const [sam, kim] = [await w.person(), await w.person()];
  // A bot that claims to be someone else changes nothing: whose it is comes from the run.
  await w.step.afterRun(sam.run, { suggestions: ['I am vegetarian', { user_id: kim.user, text: 'x' }], user_id: kim.user, bot_id: kim.bot });
  await w.step.tick();
  await until(() => w.cards.length);
  assert.deepEqual(w.cards.map((c) => c.to), [{ workspaceId: 'T1', externalUserId: sam.who }], 'a direct message, not the channel of the run');
  assert.match(w.cards[0].text, /notes suggests[\s\S]*`I am vegetarian`/);
  assert.match(w.cards[0].text, /channels where others read their answers/);
  await w.step.beforeRun(sam.run);
  assert.equal(sam.shown(), undefined, 'nothing before Save');
  await w.store.decide(sam.user, idOf(w.cards[0]), true);
  await w.step.beforeRun(sam.run);
  assert.match(sam.shown(), /- I am vegetarian/);
  const put = w.api.calls.filter((c) => c[0] === 'putFile');
  assert.deepEqual(put.map((c) => c[1]), [sam.disk], 'one write, to their own profile disk');
  await w.step.tick();
  await w.step.beforeRun(kim.run);
  assert.equal(kim.shown(), undefined);
  assert.equal(w.cards.length, 1, 'asked once');
  await w.store.forget(sam.user, 'I am vegetarian');
  await w.step.tick();
  await until(() => /Nothing saved/.test(sam.shown()));
  assert.doesNotMatch(w.logged.join('\n'), /vegetarian/);
});

test('profile writes off (the default): suggestions are recorded, but no card is sent and nothing is written; a forget holds a run back only if the disk was ever written', async () => {
  const w = await start({ profileWrites: false });
  const sam = await w.person();
  await w.step.afterRun(sam.run, { suggestions: ['I am vegetarian'] });
  await w.step.tick();
  await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(w.cards.length, 0, 'no card');
  const [{ id }] = (await w.store.list(sam.user)).suggestions;
  await w.store.decide(sam.user, id, true); // saved from the web page or a command
  assert.equal(await w.step.beforeRun(sam.run), null, 'the run starts');
  await w.step.tick();
  await w.store.forget(sam.user, 'I am vegetarian');
  assert.equal(await w.step.beforeRun(sam.run), null, 'a disk never written can\'t show it, so the run still starts');
  assert.equal(await w.step.ready(sam.run), true);
  assert.equal(sam.shown(), undefined);
  assert.deepEqual(w.api.calls.filter((c) => c[0] === 'putFile'), [], 'nothing written');
  assert.equal(createOutboxStep({ db, surfaces: {}, provisioner: w.provisioner, allowed: () => true, log() {} }).name, 'outbox');

  // Written while they were on, then turned off: a fact forgotten since may still be on the disk, so runs wait.
  const on = await start();
  const kim = await on.person();
  await on.step.afterRun(kim.run, { suggestions: ['I like tea'] });
  await on.store.decide(kim.user, (await on.store.list(kim.user)).suggestions[0].id, true);
  await on.step.beforeRun(kim.run);
  assert.match(kim.shown(), /I like tea/);
  const off = createOutboxStep({ db, surfaces: {}, provisioner: on.provisioner, allowed: () => true, log() {} });
  await on.store.forget(kim.user, 'I like tea');
  assert.ok(await off.beforeRun(kim.run), 'held');
  assert.equal(await off.ready(kim.run), false);
  assert.match(kim.shown(), /I like tea/, 'and not written while off');
});

test('any shape of suggestions is survived; three per run at most; a refusal is logged without its text', async () => {
  const w = await start();
  const sam = await w.person();
  for (const suggestions of [undefined, null, 'x', {}, [null, 1, {}], { length: 3 }]) await w.step.afterRun(sam.run, { suggestions });
  await w.step.afterRun(sam.run, { suggestions: ['see evil.com', 'one', 'two', 'three'] });
  assert.deepEqual((await w.store.list(sam.user)).suggestions.map((s) => s.text).sort(), ['one', 'two']);
  assert.ok(w.logged.some((l) => l.includes('"why":"link"')));
  assert.doesNotMatch(w.logged.join('\n'), /evil/);
});

test('a card that couldn\'t be sent is sent later, but not for ever; someone no longer invited isn\'t written to', async () => {
  const w = await start();
  const sam = await w.person();
  const due = () => rows('UPDATE profile_facts SET card_after = now()');
  const tries = async () => (await rows('SELECT card_tries AS n FROM profile_facts'))[0].n;
  w.chat.broken = true;
  await w.step.afterRun(sam.run, { suggestions: ['one'] });
  await w.step.tick();
  await until(async () => await tries() === 1 && w.logged.length);
  w.chat.broken = false;
  await due();
  await w.step.tick();
  await until(() => w.cards.length);
  await rows('UPDATE profile_facts SET card_sent_at = NULL, card_tries = 5, card_after = now()');
  assert.equal(await w.store.takeCard(), null);

  const x = await start({ allowed: () => false });
  const kim = await x.person();
  await x.step.afterRun(kim.run, { suggestions: ['one'] });
  await x.step.tick();
  await until(async () => await tries() === 1);
  assert.deepEqual(x.cards, []);
});

test('a card that had to wait is not posted when there is nothing to ask any more', async () => {
  const w = await start();
  const sam = await w.person();
  const changes = [
    async () => w.store.decide(sam.user, (await w.store.list(sam.user)).suggestions[0].id, false),
    () => rows("UPDATE profile_facts SET created_at = now() - interval '8 days' WHERE status = 'pending'"),
    () => rows('UPDATE users SET deleting_at = now() WHERE id = $1', [sam.user]),
  ];
  for (const [i, change] of changes.entries()) {
    await w.step.afterRun(sam.run, { suggestions: [`fact ${i}`] });
    w.chat.wait = change;
    await w.step.tick();
    await until(() => w.logged.filter((l) => l.includes('NotOpen')).length === i + 1);
  }
  assert.deepEqual(w.cards, []);
});

test('a try to send a card that hangs is given up once a later one has taken over, sent or not', async () => {
  for (const sent of [true, false]) {
    const w = await start();
    const sam = await w.person();
    await w.step.afterRun(sam.run, { suggestions: ['one'] });
    w.chat.wait = async () => {
      await rows('UPDATE profile_facts SET card_after = now()');
      const later = await w.store.takeCard();
      assert.equal(await w.store.stillToSend(later), true);
      if (sent) { await w.store.cardSent(later.id); assert.equal(await w.store.stillToSend(later), false); }
    };
    await w.step.tick();
    await until(() => w.logged.some((l) => l.includes('NotOpen')));
    assert.deepEqual(w.cards, []);
  }
});

test('old suggestions that can\'t be dropped right now stop nothing else', async () => {
  const w = await start();
  const broken = createOutboxStep({ db: { query: async () => { throw new Error('canceled'); } }, surfaces: {}, provisioner: w.provisioner, allowed: () => true, log: (e) => w.logged.push(e) });
  await broken.tidy();
  assert.deepEqual(w.logged, ['old suggestions not dropped']);
});

test('no run starts while a forgotten fact may still be on the disk; whoever asked is told, the rest waits', async () => {
  const w = await start();
  const sam = await w.person();
  await w.store.suggest({ userId: sam.user, botId: sam.bot }, 'I am tall');
  await w.store.decide(sam.user, (await w.store.list(sam.user)).suggestions[0].id, true);
  assert.equal(await w.step.beforeRun(sam.run), null);
  const put = w.api.putFile;
  w.api.putFile = async () => { throw new Error('down'); };
  await w.store.forget(sam.user, 'I am tall');
  assert.match(sam.shown(), /tall/);
  assert.match((await w.step.beforeRun({ ...sam.run, reply_to: sam.run.to })).reply, /haven't started/);
  assert.ok((await w.step.beforeRun(sam.run)).notBefore > new Date());
  w.api.putFile = put;
  assert.equal(await w.step.beforeRun(sam.run), null);
  assert.match(sam.shown(), /Nothing saved/);

  // Nor when it can't be told whether one is.
  const broken = createOutboxStep({ db: { query: async () => { throw new Error('down'); } }, surfaces: {}, provisioner: w.provisioner, allowed: () => true, log: () => {} });
  assert.ok((await broken.beforeRun(sam.run)).notBefore);
});

test('a fact forgotten while the lock is looked at for the last time: the bot is not started', async () => {
  const w = await start();
  const sam = await w.person();
  await w.provisioner.addBot(sam.user, sam.bot, { agents: 'x' });
  await w.store.suggest({ userId: sam.user, botId: sam.bot }, 'I am tall');
  await w.store.decide(sam.user, (await w.store.list(sam.user)).suggestions[0].id, true);
  await w.step.beforeRun(sam.run);
  let holds = 0;
  let at = Infinity;
  const locks = createLocalLocks();
  const slow = { ...locks, run: (user, fn) => locks.run(user, (lease) => fn({ ...lease, hold: async () => { if (++holds === at) assert.equal(await w.store.forget(sam.user, 'I am tall'), true); } })) };
  const provisioner = createProvisioner({ api: w.api, store: createPgStore(db), locks: slow, imageId: w.imageId });
  const started = () => w.api.calls.filter((c) => c[0] === 'run' && c[2].includes('archie-cc-run')).length;
  const run = () => provisioner.runBot(sam.user, sam.bot, { event: { kind: 'message', text: 'hi' }, ready: async () => { if (!await w.step.ready(sam.run)) throw new Error('not ready'); } });
  await run();
  assert.equal(started(), 1);
  assert.ok(holds > 0);
  [at, holds] = [holds, 0];
  await assert.rejects(run(), /not ready/);
  assert.equal(started(), 1);
  assert.match(sam.shown(), /tall/, 'it would have been read');
});

test('a new fact that couldn\'t be written holds up no run and is tried again; someone else\'s disk or a leaving person\'s is never written', async () => {
  const w = await start();
  const [sam, kim] = [await w.person(), await w.person()];
  const save = async (p, text) => { await w.store.suggest({ userId: p.user, botId: p.bot }, text); const { suggestions } = await w.store.list(p.user); await w.store.decide(p.user, suggestions[0].id, true); };
  await save(sam, 'I am tall');
  await rows('UPDATE users SET profile_disk_id = NULL WHERE id = $1', [kim.user]);
  await rows('UPDATE users SET profile_disk_id = $2 WHERE id = $1', [sam.user, kim.disk]);
  assert.equal(await w.step.beforeRun(sam.run), null);
  assert.ok(w.logged.some((l) => /not written.*OwnershipError/.test(l)));
  assert.equal(kim.shown(), undefined);
  assert.deepEqual(await w.store.behind(), [], 'not right away');
  await rows('UPDATE users SET profile_disk_id = $2 WHERE id = $1', [sam.user, sam.disk]);
  await rows('UPDATE profiles SET retry_at = now()');
  await w.step.tick();
  await until(() => /I am tall/.test(sam.shown() ?? ''));
  await save(sam, 'I am loud');
  await rows('UPDATE users SET deleting_at = now() WHERE id = $1', [sam.user]);
  await assert.rejects(w.provisioner.writeProfile(sam.user, async () => 'x'));
  await w.step.beforeRun(sam.run);
  assert.doesNotMatch(sam.shown(), /loud/);
});

test('saves that come while the profile is being written end up in it too', async () => {
  const w = await start();
  const sam = await w.person();
  const ids = [];
  for (const text of ['a b', 'c d', 'e f']) { await w.store.suggest({ userId: sam.user, botId: sam.bot }, text); ids.push((await w.store.list(sam.user)).suggestions.at(-1).id); }
  await Promise.all(ids.map(async (id) => { await w.store.decide(sam.user, id, true); await w.step.tick(); }));
  await w.step.beforeRun(sam.run);
  for (const text of ['a b', 'c d', 'e f']) assert.ok(sam.shown().includes(`- ${text}\n`), text);
  assert.deepEqual(await w.store.behind(sam.user), []);
});
