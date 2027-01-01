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
    'another time': { ...good, headers: { ...good.headers, 'x-signature-timestamp': String(Number(good.headers['x-signature-timestamp']) - 1) } },
    'another key': fake.sign(good.body, at, generateKeyPairSync('ed25519').privateKey),
    old: fake.sign(good.body, at - 301), early: fake.sign(good.body, at + 302),
    'no signature': { ...good, headers: {} }, 'half a signature': { ...good, headers: { ...good.headers, 'x-signature-ed25519': 'ab' } },
    'not JSON': fake.sign('{'),
  };
  for (const [what, r] of Object.entries(bad)) await assert.rejects(receive(discord, r), NotFromDiscord, what);
  assert.throws(() => createDiscord({ ...fake, publicKey: 'abc' }), /DISCORD_PUBLIC_KEY/);
  await assert.rejects(receive(createDiscord({ ...fake, publicKey: null }), good), /no Discord public key/);
});

test('discord: a signed ping for another application is refused, a malformed signed request is ignored, not a crash', async () => {
  const { fake, discord } = pair();
  await assert.rejects(receive(discord, fake.sign(JSON.stringify({ type: 1, application_id: '999' }))), NotFromDiscord);
  assert.deepEqual(await receive(discord, fake.sign(JSON.stringify({ type: 1 }))), { type: 1 }, 'a minimal signed ping is still answered');
  const ours = fake.command('1', 'list');
  const base = JSON.parse(ours.body);
  const command = (options) => ({ type: 2, data: { type: 1, name: 'archie', options } });
  for (const what of [
    { type: 3, data: null }, { type: 3, data: 'x' }, command('x'), command({}), command([null]), command([[]]), command([1]),
    command([{ name: 'text', value: true }]), command([{ name: 'text', value: { a: 1 } }]), command([{ name: 'text', value: 5 }]),
    command(null), command([{ name: 'text' }]), command([{ name: 'text', value: 'a' }, { name: 'text', value: 7 }]), command([{ name: 'text', value: 'a' }, { name: 'text', value: 'b' }]), command([{ name: 'other', value: 'a' }]),
  ]) {
    // Not an error and not routed: nothing comes out for the router to act on.
    assert.equal(await receive(discord, fake.sign(JSON.stringify({ ...base, ...what }))), null, JSON.stringify(what));
  }
  assert.equal((await receive(discord, fake.sign(JSON.stringify({ ...base, ...command([]) })))).text, '', 'no text given: an empty command, as before');
  assert.equal(await receive(discord, fake.sign(JSON.stringify({ ...base, type: 3, data: null }))), null);
});

test('discord: commands and presses say who, what and where; other kinds and other apps are ignored', async () => {
  const { fake, discord } = pair();
  const c = await receive(discord, fake.command('1', ' new two "x" '));
  assert.deepEqual({ ...c, dedupeKey: null }, { kind: 'command', dedupeKey: null, surface: 'discord', workspaceId: '', externalUserId: '1', channelId: '300', text: 'new two "x"' });
  assert.match(c.dedupeKey, /^discord:command:\d+$/);
  assert.equal((await receive(discord, fake.command('1', ''))).text, '');
  assert.equal((await receive(discord, fake.command('1', 'x', { member: undefined, user: { id: '5' } }))).externalUserId, '5', 'in a direct message');
  assert.deepEqual(discord.defer(c), { type: 5, data: { flags: 64 } });
  const r = fake.command('1', 'list');
  const asked = await receive(discord, r);
  assert.ok(!JSON.stringify(asked).includes(JSON.parse(r.body).token), 'the token goes nowhere else');
  await discord.finish(asked, 'hi @everyone');
  assert.equal(fake.answerTo(r), 'hi @everyone');
  assert.deepEqual(fake.calls.at(-1)[2].allowed_mentions, { parse: [] });
  await discord.finish(asked, 'x'.repeat(5000));
  await discord.finish(asked, null);
  assert.match(fake.answerTo(r), /didn't work/);

  const card = { channel: '300', id: '9' };
  const p = await receive(discord, fake.press('1', 'stop:1', card));
  assert.deepEqual({ ...p, dedupeKey: null }, { kind: 'press', dedupeKey: null, surface: 'discord', workspaceId: '', externalUserId: '1', action: 'stop:1', message: { channelId: '300', messageId: '9', card: true } });
  assert.deepEqual(discord.defer(p), { type: 6 });
  for (const r of [fake.press('1', 'a', card, { application_id: '7' }), fake.press('1', 'x'.repeat(101), card), fake.press('1', 'a', card, { data: { component_type: 3, custom_id: 'a' } }),
    fake.command('1', 'x', { type: 4 }), fake.command('1', 'x', { data: { type: 1, name: 'other' } })]) assert.equal(await receive(discord, r), null);
});

test('discord: a mention is answered in the channel as a reply to it, a thread we are in goes on, and nothing is ever started', async () => {
  const { fake, discord } = pair();
  await discord.reply({ channelId: '300', threadId: '55' }, 'one');
  await discord.reply({ channelId: '300', threadId: '55' }, 'two');
  assert.deepEqual(fake.messages.map((m) => [m.channel, m.text, m.answers]), [['300', 'one', '55'], ['300', 'two', '55']]);
  assert.equal(fake.calls.filter(([, p]) => p.endsWith('/threads')).length, 0, 'no thread is started');
  fake.channels.set('88', { id: '88', type: 11, parent_id: '300' });
  await discord.reply({ channelId: '300', threadId: '88' }, 'in a thread');
  assert.deepEqual(fake.texts('88'), ['in a thread']);
  await assert.rejects(discord.reply({ channelId: '999', threadId: '999' }, 'x'), (err) => err.code === 10003 && err.refused);
  await assert.rejects(discord.post({ channelId: '../users/1' }, 'x'), /not a Discord id/);
});

test('discord: typing shows in the channel when the conversation is a message, and in the thread when it is one', async () => {
  const { fake, discord } = pair();
  const stop = await discord.working({ channelId: '300', threadId: '55' });
  await stop();
  fake.channels.set('88', { id: '88', type: 11, parent_id: '300' });
  await (await discord.working({ channelId: '300', threadId: '88' }))();
  assert.deepEqual(fake.typing.map((x) => x.channel), ['300', '88']);
  await assert.rejects(discord.working({ channelId: '999', threadId: '999' }), (err) => err.code === 10003);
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
  for (const [status, text, refused] of [[403, '{"code":50013}', true], [403, '{}', false], [404, 'oops', false], [408, '{"code":0}', false], [500, '{}', false], [502, '{"code":10003}', false],
    [429, '{"retry_after":60,"global":false}', true],
    [429, 'slow down', false], [429, '{}', false], [429, '{"code":0}', false], [429, '{"retry_after":0}', false], [429, '{"retry_after":"0","global":false}', false]]) {
    let sent = 0;
    const d = createDiscord({ ...fake, fetch: async () => { sent++; return new Response(text, { status, headers: { 'retry-after': '0' } }); } });
    await assert.rejects(d.post({ channelId: '300' }, 'x'), (err) => err.refused === refused && !err.message.includes(fake.botToken));
    assert.equal(sent, 1, `${status} ${text}`);
  }
});

test('discord: cards have buttons that go when they are edited; whispers are direct messages', async () => {
  const { fake, discord } = pair();
  const card = await discord.card({ externalUserId: '1' }, `${'long '.repeat(500)}sure?`, [{ action: 'yes', label: 'Yes', style: 'primary' }, { action: 'no', label: 'No' }]);
  assert.deepEqual(fake.messages.map((m) => m.buttons.map((b) => b.custom_id)), [[], ['yes', 'no']]);
  await discord.edit(card, 'done');
  await assert.rejects(discord.edit({ ...card, messageId: '1' }, 'done'), (err) => err.code === 10008 && err.gone === true, 'somebody deleted it');
  assert.deepEqual([fake.messages[1].text, fake.messages[1].buttons], ['done', []]);
  const before = fake.messages.length;
  await assert.rejects(discord.card({ channelId: '300' }, `${'a](b '.repeat(500)}`, [{ action: 'x', label: 'x' }], { single: true }), /one message/);
  assert.equal(fake.messages.length, before, 'a card that would split sends no part');
  await assert.rejects(discord.card({ channelId: '300' }, 'x', [{ action: 'x'.repeat(101), label: 'x' }]), /buttons/);
  await discord.whisper({ channelId: '300', externalUserId: '2' }, 'secret');
  assert.deepEqual([fake.texts('300'), fake.texts(fake.dmOf('2'))], [[], ['secret']]);
});

test('discord: a quiet card comes without a notification, any other with one', async () => {
  const { fake, discord } = pair();
  for (const quiet of [true, false, undefined]) await discord.card({ channelId: '900000000000000001', externalUserId: '1' }, 'Do it?', [{ action: 'a:b', label: 'Yes' }], { single: true, quiet });
  assert.deepEqual(fake.messages.map((m) => !!(m.flags & 4096)), [true, false, false]);
  assert.ok(fake.messages.every((m) => m.flags & 4), 'and never with a preview of a link');
  assert.equal(discord.quiet, true);
});

test('discord: an unclear answer about a thread never leads to a second message', async () => {
  const { fake } = pair();
  // It is posted, but what comes back is an error that looks like "no such thread".
  const discord = createDiscord({ ...fake, fetch: async (url, init) => {
    const res = await fake.fetch(url, init);
    return init.method === 'POST' && url.endsWith('/55/messages') && res.ok ? new Response('{"code":10003}', { status: 502 }) : res;
  } });
  fake.channels.set('55', { id: '55', type: 11, parent_id: '300' });
  await assert.rejects(discord.reply({ channelId: '300', threadId: '55' }, 'one'), (err) => !err.refused);
  assert.deepEqual(fake.messages.map((m) => m.text), ['one']);
});

test('discord: what follows a command or a press waits as Discord asks, and a notice is never doubled', async () => {
  const fake = createFakeDiscord();
  for (const [kind, status, text, times] of [['command', 429, '{"retry_after":60,"global":false}', 1], ['press', 429, '{"retry_after":60,"global":false}', 1], ['press', 502, 'oops', 1], ['command', 502, 'oops', 2], ['press', 404, '{"code":10015}', 2]]) {
    let sent = 0;
    // receive() and finish() have to be the same adapter's, as it keeps the token.
    const d = createDiscord({ ...fake, fetch: async (url, init) => (++sent < 2 ? new Response(text, { status }) : fake.fetch(url, init)) });
    const incoming = await receive(d, kind === 'command' ? fake.command('1', 'list') : fake.press('1', 'a', { channel: '300', id: '9' }));
    await (times === 1 ? assert.rejects(d.finish(incoming, null, true)) : d.finish(incoming, null, true));
    assert.equal(sent, times, `${kind} ${status}`);
  }
});

test('discord: a reaction is put on a message with an allowed name, as its emoji, and nothing else', async () => {
  const { fake, discord } = pair();
  fake.channels.set('300', { id: '300', type: 0 });
  await discord.react({ channelId: '300', messageId: '555' }, 'heart');
  assert.deepEqual(fake.reactions, [{ channel: '300', message: '555', emoji: '❤️' }]);
  await assert.rejects(discord.react({ channelId: '300', messageId: '555' }, 'skully'), (e) => e.refused === true);
  await assert.rejects(discord.react({ channelId: '300/x', messageId: '555' }, 'heart'), (e) => e.refused === true);
  assert.equal(fake.reactions.length, 1);
});

test('discord: custom emoji are only that server’s in a server, and in a direct message those of the servers the person is in', async () => {
  const { fake, discord } = pair();
  const server = (id, people, emojis) => fake.guilds.set(id, { id, name: id, owner_id: '99', roles: [{ id, permissions: '0' }], members: Object.fromEntries([fake.self, ...people].map((p) => [p, []])), emojis });
  server('400', ['1', '2'], [{ id: '11', name: 'owl' }, { id: '12', name: 'vip', roles: ['7'] }, { id: '13', name: 'gone', available: false }, { id: '14', name: 'sub', managed: true }]);
  server('500', ['1'], [{ id: '21', name: 'dance', animated: true }]);
  fake.channels.set('300', { id: '300', type: 0, guild_id: '400' });
  fake.channels.set('301', { id: '301', type: 1 });
  const at = async (externalUserId, channelId) => (await discord.emojis({ externalUserId, react: { channelId, messageId: '555' } })).list;
  assert.deepEqual((await at('1', '300')).map((e) => e.shown), ['<:owl:11>'], 'nothing of another server, though they are in it');
  const all = await at('1', '301');
  assert.deepEqual(all.map((e) => e.shown), ['<:owl:11>', '<a:dance:21>']);
  fake.channels.set('302', { id: '302', type: 3 });
  assert.deepEqual(await at('1', '302'), [], 'nor in a group of people');
  assert.deepEqual((await at('2', '301')).map((e) => e.name), ['owl'], 'nothing of a server they are not in');
  delete fake.guilds.get('500').members['1'];
  assert.deepEqual((await at('1', '301')).map((e) => e.name), ['owl'], 'not once they have left it, also if it was listed just now');
  await discord.react({ channelId: '301', messageId: '555' }, all[1]);
  assert.deepEqual(fake.reactions, [{ channel: '301', message: '555', emoji: 'dance:21' }]);
  await assert.rejects(discord.react({ channelId: '301', messageId: '555' }, { name: 'dance', id: '21/x' }));
});

test('discord: listing custom emoji: asked once for all, stops when it takes too long, and a server that fails costs only its own', async (t) => {
  const fake = createFakeDiscord();
  for (const [id, name] of [['400', 'owl'], ['500', 'dance'], ['600', 'frog']]) fake.guilds.set(id, { id, name: id, owner_id: '99', roles: [], members: { [fake.self]: [], 1: [] }, emojis: [{ id: `${id}1`, name }] });
  fake.channels.set('301', { id: '301', type: 1 });
  let asked = []; let answer = null;
  const make = () => createDiscord({ ...fake, fetch: async (url, init) => { const path = new URL(url).pathname.replace('/api/v10', ''); asked.push(path); return await answer?.(path) ?? fake.fetch(url, init); } });
  const to = { externalUserId: '1', react: { channelId: '301', messageId: '555' } };
  const names = async (d, o) => (await d.emojis(to, o)).list.map((e) => e.name);
  const one = make();
  assert.deepEqual(await Promise.all([names(one), names(one)]), Array(2).fill(['owl', 'dance', 'frog']));
  assert.equal(asked.filter((p) => p.endsWith('/emojis')).length, 3, 'two at once share the lists');
  answer = (path) => (path === '/guilds/500/emojis' ? new Response('oops', { status: 502 }) : null);
  assert.deepEqual(await names(make()), ['owl', 'frog']);
  await assert.rejects(names(make(), { check: async () => { throw new Error('claim lost'); } }), /claim lost/);
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  asked = [];
  answer = (path) => { if (path === '/users/@me/guilds') clock = 3001; return null; };
  assert.deepEqual(await names(make()), []);
  assert.deepEqual(asked, ['/channels/301', '/users/@me/guilds'], 'nothing is asked once the time is over');
  [asked, clock] = [[], 0];
  answer = (path) => { if (path !== '/channels/301') return null; clock = 3001; return new Response('{"retry_after":0,"global":false}', { status: 429 }); };
  await assert.rejects(names(make()), /too long/);
  assert.equal(asked.length, 1, 'nor again after too many requests');
});

test('discord: a card whose recipient check fails sends nothing, not even the first part', async () => {
  const { fake, discord } = pair();
  const before = fake.messages.length;
  await assert.rejects(discord.card({ channelId: '300', externalUserId: '1' }, 'sure?', [{ action: 'yes', label: 'Yes' }], { single: true, check: async () => { throw new Error('stale'); } }), /stale/);
  assert.equal(fake.messages.length, before);
});

test('discord: a post can call somebody by name, and nobody else; with no room for the name it goes ahead of the words', async () => {
  const { fake, discord } = pair();
  await discord.post({ channelId: '300' }, 'tea, <@9> @everyone', { mention: '7' });
  const [, , sent] = fake.calls.at(-1);
  assert.match(sent.content, /^<@7> .*tea/s);
  assert.deepEqual(sent.allowed_mentions, { parse: [], users: ['7'] });
  let checks = 0;
  const before = fake.calls.length;
  await discord.post({ channelId: '300' }, 'x'.repeat(1999), { mention: '7', check: async () => { checks += 1; } });
  const two = fake.calls.slice(before).map((c) => c[2]).filter((b) => b?.content);
  assert.deepEqual(two.map((b) => [b.content.length, b.allowed_mentions]), [[4, { parse: [], users: ['7'] }], [1999, { parse: [] }]]);
  assert.ok(checks >= 1);
  await assert.rejects(discord.post({ channelId: '300' }, 'x', { mention: '7> @everyone' }), { refused: true });
});
