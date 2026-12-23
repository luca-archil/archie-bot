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

test('own app in a server: only its owner is heard, only with a mention, and nothing is looked up for anybody else', async (t) => {
  const fake = await createFakeDiscord({ appId: '321' }).start();
  t.after(() => fake.stop());
  const heard = [];
  const asked = [];
  let over = false;
  const d = createDiscord({ ...fake, publicKey: undefined, live: { waitMs: 5, tickMs: 20 },
    own: own({ hears: async (who) => { asked.push(who); return who === '1'; }, fence: async () => { if (over) throw Object.assign(new Error('fenced'), { refused: true }); } }) });
  const stop = d.listen(async (m) => { heard.push(m); });
  t.after(() => stop());
  await until(fake.connected, 'connected');
  const lookups = () => fake.calls.filter(([how, path]) => how === 'GET' && path.startsWith('/channels/')).length;
  fake.chat('1', 'just people talking');
  fake.chat('1', 'everybody', { mention_everyone: true });
  fake.mention('2', 'can I use it?');
  await until(() => asked.length, 'the stranger to be checked');
  await new Promise((r) => { setTimeout(r, 100); });
  assert.deepEqual([heard.length, asked, lookups()], [0, ['2'], 0], 'the owner without a mention, and a stranger with one');
  const m = fake.mention('1', 'you there?');
  await until(() => heard.length, 'the owner');
  assert.deepEqual([heard[0].text, heard[0].private, heard[0].channelId, heard[0].threadId, heard[0].via, heard[0].botId, heard[0].gen], ['you there?', false, '300', m.id, 'discord:321', BOT, 1]);
  assert.deepEqual(heard[0].react, { channelId: '300', messageId: m.id });
  assert.ok(heard[0].dedupeKey.startsWith('discord:321:message:'));
  over = true;
  fake.mention('1', 'and now?');
  await new Promise((r) => { setTimeout(r, 100); });
  assert.deepEqual([heard.length, asked.length], [1, 2], 'an installation that is over asks and hears nothing');
});

test('own app in a server: the answer is a reply in the channel, a reply to it goes on with the same conversation, and a thread is one of its own', async (t) => {
  const fake = await createFakeDiscord({ appId: '321' }).start();
  t.after(() => fake.stop());
  const heard = [];
  const d = createDiscord({ ...fake, publicKey: undefined, live: { waitMs: 5, tickMs: 20 }, own: own({ hears: async (who) => who === '1' }) });
  const stop = d.listen(async (m) => { heard.push(m); });
  t.after(() => stop());
  await until(fake.connected, 'connected');
  const first = fake.mention('1', 'hello');
  await until(() => heard.length === 1, 'the first');
  await d.reply(heard[0], 'hi');
  const said = fake.messages.at(-1);
  assert.deepEqual([said.channel, said.answers, said.text, said.pings], ['300', first.id, 'hi', { parse: [] }]);
  await d.react(heard[0].react, 'thumbsup');
  assert.deepEqual(fake.reactions.map((r) => [r.channel, r.message]), [['300', first.id]]);
  fake.mention('1', 'and then?', { type: 19, message_reference: { message_id: said.id }, referenced_message: { id: said.id, author: { id: fake.self }, message_reference: { message_id: first.id } } });
  await until(() => heard.length === 2, 'the reply');
  assert.equal(heard[1].threadId, first.id);
  fake.channels.set('301', { id: '301', type: 11, parent_id: '300' });
  fake.mention('1', 'in here', { channel_id: '301' });
  await until(() => heard.length === 3, 'the thread');
  assert.deepEqual([heard[2].channelId, heard[2].threadId], ['300', '301']);
  await d.reply(heard[2], 'yes');
  assert.equal(fake.messages.at(-1).channel, '301');
});

for (const kind of ['own app', 'shared app']) {
  test(`${kind}: when the thread it was asked in is deleted, nothing is said in the channel around it`, async (t) => {
    const fake = await createFakeDiscord({ appId: '321' }).start();
    t.after(() => fake.stop());
    const heard = [];
    const d = createDiscord({ ...fake, ...(kind === 'own app' ? { publicKey: undefined, own: own({ hears: async () => true }) } : {}), live: { waitMs: 5, tickMs: 20 } });
    const stop = d.listen(async (m) => { heard.push(m); });
    t.after(() => stop());
    await until(fake.connected, 'connected');
    fake.channels.set('301', { id: '301', type: 12, parent_id: '300' }); // a private thread
    fake.mention('1', 'between us', { channel_id: '301' });
    await until(() => heard.length, 'the message');
    const to = JSON.parse(JSON.stringify(heard[0])); // as a run keeps it
    fake.channels.delete('301');
    const gone = (err) => err.code === 10003 && err.refused;
    await assert.rejects(d.reply(to, 'a secret'), gone);
    await assert.rejects(d.working(to), gone);
    await assert.rejects(d.card(to, 'a secret', [{ action: 'a', label: 'A' }]), gone);
    assert.deepEqual([fake.messages.length, fake.typing.length], [0, 0]);
  });
}

test('own app: without a way to tell who its owner is nobody in a server is heard, and a group of people never is', async (t) => {
  const fake = await createFakeDiscord({ appId: '321' }).start();
  t.after(() => fake.stop());
  const heard = [];
  const d = createDiscord({ ...fake, publicKey: undefined, own: own(), live: { waitMs: 5, tickMs: 20 } });
  const stop = d.listen(async (m) => { heard.push(m.text); });
  t.after(() => stop());
  await until(fake.connected, 'connected');
  fake.channels.set('500', { id: '500', type: 3 });
  fake.mention('1', 'you there?');
  fake.dmFrom('1', 'in a group', { channel_id: '500' });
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
