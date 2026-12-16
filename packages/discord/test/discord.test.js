import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscord, NotFromDiscord } from '../src/index.js';
import { createFakeDiscord } from '../src/fake-discord.js';

const pair = (o) => { const fake = createFakeDiscord(); return { fake, discord: createDiscord({ ...fake, ...o }) }; };
const receive = (discord, r) => discord.receive({ headers: r.headers, raw: Buffer.from(r.body) });

test('discord: only requests Discord signed in the last five minutes are read, and its test ping is answered', async () => {
  const { fake, discord } = pair();
  assert.deepEqual(await receive(discord, fake.ping()), { type: 1 });
  const good = fake.command('1', 'list');
  const at = Math.floor(Date.now() / 1000);
  const bad = {
    'another body': { ...good, body: good.body.replace('list', 'lust') },
    'another time': { ...good, headers: { ...good.headers, 'x-signature-timestamp': String(at - 1) } },
    'another key': fake.sign(good.body, at, generateKeyPairSync('ed25519').privateKey),
    old: fake.sign(good.body, at - 301), early: fake.sign(good.body, at + 302),
    'no signature': { ...good, headers: {} }, 'half a signature': { ...good, headers: { ...good.headers, 'x-signature-ed25519': 'ab' } },
    'not JSON': fake.sign('{'),
  };
  for (const [what, r] of Object.entries(bad)) await assert.rejects(receive(discord, r), NotFromDiscord, what);
  assert.throws(() => createDiscord({ ...fake, publicKey: 'abc' }), /DISCORD_PUBLIC_KEY/);
  await assert.rejects(receive(createDiscord({ ...fake, publicKey: null }), good), /no Discord public key/);
});

test('discord: commands and presses say who, what and where; other kinds and other apps are ignored', async () => {
  const { fake, discord } = pair();
  const c = await receive(discord, fake.command('1', ' new two "x" '));
  assert.deepEqual({ ...c, dedupeKey: null }, { kind: 'command', dedupeKey: null, surface: 'discord', workspaceId: '', externalUserId: '1', text: 'new two "x"' });
  assert.match(c.dedupeKey, /^discord:command:\d+$/);
  assert.equal((await receive(discord, fake.command('1', ''))).text, '');
  assert.equal((await receive(discord, fake.command('1', 'x', { member: undefined, user: { id: '5' } }))).externalUserId, '5', 'in a direct message');
  assert.deepEqual(discord.answer('hi @everyone', c), { type: 4, data: { content: 'hi @everyone', allowed_mentions: { parse: [] }, flags: 68 } });
  assert.ok(discord.answer('x'.repeat(5000), c).data.content.length <= 2000);

  const card = { channel: '300', id: '9' };
  const p = await receive(discord, fake.press('1', 'stop:1', card));
  assert.deepEqual({ ...p, dedupeKey: null }, { kind: 'press', dedupeKey: null, surface: 'discord', workspaceId: '', externalUserId: '1', action: 'stop:1', message: { channelId: '300', messageId: '9', card: true } });
  assert.deepEqual(discord.answer('', p), { type: 6 });
  for (const r of [fake.press('1', 'a', card, { application_id: '7' }), fake.press('1', 'x'.repeat(101), card), fake.press('1', 'a', card, { data: { component_type: 3, custom_id: 'a' } }),
    fake.command('1', 'x', { type: 4 }), fake.command('1', 'x', { data: { type: 1, name: 'other' } })]) assert.equal(await receive(discord, r), null);
});

test('discord: a mention is answered in a thread on it, a thread goes on, and without leave to start one it is an answer', async () => {
  const { fake, discord } = pair();
  await discord.reply({ channelId: '300', threadId: '55' }, 'one');
  await discord.reply({ channelId: '300', threadId: '55' }, 'two');
  assert.deepEqual(fake.texts('55'), ['one', 'two']);
  assert.equal(fake.calls.filter(([, p]) => p.endsWith('/threads')).length, 1);
  await Promise.all(['a', 'b'].map((x) => discord.reply({ channelId: '300', threadId: '57' }, x)));
  assert.deepEqual(fake.texts('57').sort(), ['a', 'b'], 'both found no thread, one started it');
  fake.channels.get('300').noThreads = true;
  await discord.reply({ channelId: '300', threadId: '56' }, 'three');
  assert.deepEqual(fake.messages.at(-1).answers, '56');
  await assert.rejects(discord.reply({ channelId: '999', threadId: '999' }, 'x'), (err) => err.code === 10003 && err.refused);
  await assert.rejects(discord.post({ channelId: '../users/1' }, 'x'), /not a Discord id/);
});

test("discord: a bot's words can't ping anyone or disguise a link, and long ones fit", async () => {
  const { fake, discord } = pair();
  const said = await discord.reply({ channelId: fake.dmOf('1'), threadId: fake.dmOf('1') }, '@everyone <@1> [bank](https://evil.example)');
  await discord.edit(said, '[bank](https://evil.example) <@&2>');
  const [m] = fake.messages;
  assert.deepEqual([m.pings, m.flags & 4], [{ parse: [] }, 4]);
  assert.ok(!m.text.includes('](') && !m.edits[0].includes(']('));
  for (const text of ['word '.repeat(1500), ']('.repeat(3000), '\u{1F600}'.repeat(2500)]) {
    const parts = discord.parts(text);
    for (const p of parts) await discord.post({ channelId: '300' }, p);
    assert.equal(parts.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
    await discord.edit(said, text);
  }
});

test('discord: told to wait, it asks whether it still should; errors say whether the message may be there', async () => {
  const { fake, discord } = pair();
  let asked = 0;
  fake.slowDown(2);
  await discord.post({ channelId: '300' }, 'hi', { check: () => { asked++; } });
  assert.deepEqual([asked, fake.texts('300')], [2, ['hi']]);
  fake.slowDown(1);
  await assert.rejects(discord.post({ channelId: '300' }, 'late', { check: () => { throw new Error('lost'); } }), /lost/);
  assert.deepEqual(fake.texts('300'), ['hi']);
  for (const [status, text, refused] of [[403, '{"code":50013}', true], [500, '{}', false], [502, 'oops', false]]) {
    const d = createDiscord({ ...fake, fetch: async () => new Response(text, { status }) });
    await assert.rejects(d.post({ channelId: '300' }, 'x'), (err) => err.refused === refused && !err.message.includes(fake.botToken));
  }
});

test('discord: cards have buttons that go when they are edited; whispers are direct messages', async () => {
  const { fake, discord } = pair();
  const card = await discord.card({ externalUserId: '1' }, `${'long '.repeat(500)}sure?`, [{ action: 'yes', label: 'Yes', style: 'primary' }, { action: 'no', label: 'No' }]);
  assert.deepEqual(fake.messages.map((m) => m.buttons.map((b) => b.custom_id)), [[], ['yes', 'no']]);
  await discord.edit(card, 'done');
  assert.deepEqual([fake.messages[1].text, fake.messages[1].buttons], ['done', []]);
  await assert.rejects(discord.card({ channelId: '300' }, 'x', [{ action: 'x'.repeat(101), label: 'x' }]), /buttons/);
  await discord.whisper({ channelId: '300', externalUserId: '2' }, 'secret');
  assert.deepEqual([fake.texts('300'), fake.texts(fake.dmOf('2'))], [[], ['secret']]);
});
