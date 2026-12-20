// A bot's own Discord app: its events say which bot and app they are for, it adds no name to what it says, and its token can be checked and its profile set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscord, inspectToken } from '../src/index.js';
import { createFakeDiscord } from '../src/fake-discord.js';

const BOT = '0d0f0f0f-0000-4000-8000-000000000001';
const OWNER = '0d0f0f0f-0000-4000-8000-000000000002';
const own = (o = {}) => ({ botId: BOT, userId: OWNER, gen: 1, botUserId: '200', fence: async () => {}, ...o });
const until = async (ok, what) => { for (let i = 0; i < 500; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail(`never happened: ${what}`); };

test('own app: messages carry the bot and the app, answers have no name in front, and no slash command is registered', async (t) => {
  const fake = await createFakeDiscord({ appId: '321' }).start();
  t.after(() => fake.stop());
  const heard = [];
  const d = createDiscord({ ...fake, publicKey: undefined, own: own(), live: { waitMs: 5, tickMs: 20 } });
  assert.equal(d.via, 'discord:321');
  assert.deepEqual(d.paths, []);
  const stop = d.listen(async (m) => { heard.push(m); });
  t.after(() => stop());
  await until(fake.connected, 'connected');
  fake.dmFrom('1', 'hello');
  await until(() => heard.length, 'a message');
  assert.deepEqual([heard[0].botId, heard[0].userId, heard[0].gen], [BOT, OWNER, 1]);
  assert.equal(heard[0].via, 'discord:321');
  assert.ok(heard[0].dedupeKey.startsWith('discord:321:message:'));
  assert.equal(fake.commands.size, 0, 'no /archie command from an own app');
  await d.reply({ ...heard[0], as: { name: 'Scout', icon: 'owl' } }, 'hi back');
  assert.equal(fake.messages.at(-1).text, 'hi back');
});

test('own app: the profile sets username and avatar; a name limit is a slow error and changes nothing', async (t) => {
  const fake = await createFakeDiscord().start();
  t.after(() => fake.stop());
  const d = createDiscord({ ...fake, publicKey: undefined, own: own() });
  await d.profile({ name: 'Scout', png: Buffer.from('png') });
  assert.equal(fake.profiles[0].username, 'Scout');
  assert.equal(fake.profiles[0].avatar, `data:image/png;base64,${Buffer.from('png').toString('base64')}`);
  fake.nameLimit = true;
  await assert.rejects(d.profile({ name: 'Other' }), { slow: true });
  assert.equal(fake.profiles.length, 1);
});

test('inspectToken says which app and bot a token is for, and whether the app is public', async (t) => {
  const fake = await createFakeDiscord({ appId: '321', self: '654' }).start();
  t.after(() => fake.stop());
  fake.isPublic = true;
  assert.deepEqual(await inspectToken(fake.botToken, { fetch: fake.fetch }), { appId: '321', botUserId: '654', name: 'Fake app', isPublic: true });
  await assert.rejects(inspectToken('short', { fetch: fake.fetch }), { refused: true });
});

test('own app: a public key or a bot id that isn\'t one is refused up front', () => {
  assert.throws(() => createDiscord({ appId: '1', botToken: 'x'.repeat(30), publicKey: 'aa', own: own() }));
  assert.throws(() => createDiscord({ appId: '1', botToken: 'x'.repeat(30), own: own({ botId: 'a b' }) }));
  assert.throws(() => createDiscord({ appId: '1', botToken: 'x'.repeat(30), own: { botId: BOT } }), /generation/);
});

test('own app: the fence is asked before every request, retries included, and a refusal stops it', async (t) => {
  const fake = await createFakeDiscord().start();
  t.after(() => fake.stop());
  let open = true;
  let asked = 0;
  const d = createDiscord({ ...fake, publicKey: undefined, own: own({ fence: async () => { asked += 1; if (!open) throw Object.assign(new Error('fenced'), { refused: true }); } }) });
  await d.profile({ name: 'One' });
  await d.reply({ channelId: '300', threadId: '300' }, 'hi').catch(() => {});
  assert.ok(asked >= 2);
  open = false;
  const before = fake.calls.length;
  await assert.rejects(d.profile({ name: 'Two' }), { refused: true });
  await assert.rejects(d.post({ channelId: '300' }, 'late'), { refused: true });
  assert.equal(fake.calls.length, before, 'nothing reached Discord');
});

test('own app: a live connection that is another bot than the recorded one ends for good', async (t) => {
  const fake = await createFakeDiscord({ self: '200' }).start();
  t.after(() => fake.stop());
  const hopeless = [];
  const d = createDiscord({ ...fake, publicKey: undefined, own: own({ botUserId: '999' }), live: { waitMs: 5, tickMs: 20, onHopeless: (c) => hopeless.push(c) } });
  const stop = d.listen(async () => {});
  t.after(() => stop());
  await until(() => hopeless.length, 'hopeless');
  assert.deepEqual(hopeless, ['wrong_bot']);
});

test('own app: only direct messages are heard: a server message, even one that mentions the bot, is dropped before anything is looked up', async (t) => {
  const fake = await createFakeDiscord({ appId: '321' }).start();
  t.after(() => fake.stop());
  const heard = [];
  const d = createDiscord({ ...fake, publicKey: undefined, own: own(), live: { waitMs: 5, tickMs: 20 } });
  const stop = d.listen(async (m) => { heard.push(m.text); });
  t.after(() => stop());
  await until(fake.connected, 'connected');
  fake.chat('1', 'just people talking');
  fake.mention('1', 'you there?');
  fake.dmFrom('1', 'a direct one');
  await until(() => heard.length, 'the direct message');
  await new Promise((r) => { setTimeout(r, 100); });
  assert.deepEqual(heard, ['a direct one']);
});

test('own app: an installation that is over is not connected, identified or heard: the fence is asked first', async (t) => {
  const fake = await createFakeDiscord({ appId: '321' }).start();
  t.after(() => fake.stop());
  const heard = [];
  let open = true;
  const asked = [];
  const fence = async () => { asked.push(1); if (!open) throw Object.assign(new Error('over'), { fenced: true }); };
  const hopeless = [];
  const d = createDiscord({ ...fake, publicKey: undefined, own: own({ fence }), live: { waitMs: 5, tickMs: 20, onHopeless: (c) => hopeless.push(c) } });
  const stop = d.listen(async (m) => { heard.push(m.text); });
  t.after(() => stop());
  await until(fake.connected, 'connected');
  assert.ok(asked.length >= 1, 'asked before it connected');
  open = false;
  fake.dmFrom('1', 'too late');
  await new Promise((r) => { setTimeout(r, 150); });
  assert.deepEqual(heard, [], 'a message accepted for an installation that is over is dropped');
  assert.ok(Array.isArray(hopeless));
});
