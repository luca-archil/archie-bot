// A bot's own Discord app: its events say which bot and app they are for, it adds no name to what it says, and its token can be checked and its profile set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscord, inspectToken } from '../src/index.js';
import { createFakeDiscord } from '../src/fake-discord.js';

const BOT = '0d0f0f0f-0000-4000-8000-000000000001';
const until = async (ok, what) => { for (let i = 0; i < 500; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail(`never happened: ${what}`); };

test('own app: messages carry the bot and the app, answers have no name in front, and no slash command is registered', async (t) => {
  const fake = await createFakeDiscord({ appId: '321' }).start();
  t.after(() => fake.stop());
  const heard = [];
  const d = createDiscord({ ...fake, publicKey: undefined, own: { botId: BOT }, live: { waitMs: 5, tickMs: 20 } });
  assert.equal(d.via, 'discord:321');
  assert.deepEqual(d.paths, []);
  const stop = d.listen(async (m) => { heard.push(m); });
  t.after(() => stop());
  await until(fake.connected, 'connected');
  fake.dmFrom('1', 'hello');
  await until(() => heard.length, 'a message');
  assert.equal(heard[0].botId, BOT);
  assert.equal(heard[0].via, 'discord:321');
  assert.ok(heard[0].dedupeKey.startsWith('discord:321:message:'));
  assert.equal(fake.commands.size, 0, 'no /archie command from an own app');
  await d.reply({ ...heard[0], as: { name: 'Scout', icon: 'owl' } }, 'hi back');
  assert.equal(fake.messages.at(-1).text, 'hi back');
});

test('own app: the profile sets username and avatar; a name limit is a slow error and changes nothing', async (t) => {
  const fake = await createFakeDiscord().start();
  t.after(() => fake.stop());
  const d = createDiscord({ ...fake, publicKey: undefined, own: { botId: BOT } });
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
  assert.throws(() => createDiscord({ appId: '1', botToken: 'x'.repeat(30), publicKey: 'aa', own: { botId: BOT } }));
  assert.throws(() => createDiscord({ appId: '1', botToken: 'x'.repeat(30), own: { botId: 'a b' } }));
});
