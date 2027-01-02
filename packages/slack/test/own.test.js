import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSlack, inspectTokens, OWN_SCOPES, ownAppLink, ownManifest, ownTokenName, packTokens, unpackTokens } from '../src/index.js';
import { slackAddress } from '../src/live.js';
import { createFakeSlack } from '../src/fake-slack.js';
import { createFakeSocket } from '../src/fake-socket.js';

const BOT = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (ok, what) => { for (let i = 0; i < 500; i++) { if (await ok()) return; await pause(10); } assert.fail(`never happened: ${what}`); };
const fenced = () => Object.assign(new Error('over'), { refused: true, fenced: true });

const READS = [...OWN_SCOPES, 'channels:history'];

async function start(t, { onIncoming, live, own, listen = true, ...o } = {}) {
  const slack = createFakeSlack({ appId: 'AOWN', teamId: 'T1', botUserId: 'UOWN', botToken: 'xoxb-own-token', scopes: [...OWN_SCOPES], strangers: true });
  const socket = await createFakeSocket(slack, { appToken: 'xapp-1-AOWN-1-secret' }).start();
  const heard = [];
  const logged = [];
  const over = [];
  const state = { fence: null };
  const surface = createSlack({
    appId: 'AOWN', teamId: 'T1', botToken: slack.botToken, appToken: socket.appToken, fetch: socket.fetch, log: (...x) => logged.push(x),
    live: { waitMs: 5, tickMs: 20, trusted: socket.trusted, onHopeless: (why) => over.push(why), ...live },
    own: { botId: BOT, userId: OWNER, gen: 3, botUserId: 'UOWN', fence: async () => { if (state.fence) throw state.fence; }, hears: async (id) => id === 'U7', ...own }, ...o,
  });
  const stop = listen ? surface.listen(onIncoming ?? (async (m) => { heard.push(m); })) : async () => {};
  t.after(async () => { await stop(); await socket.stop(); });
  if (listen) await until(() => logged.some(([x]) => x === 'slack connected'), 'connected');
  return { slack, socket, surface, heard, logged, over, state, stop, texts: () => heard.map((m) => m.text) };
}

test('own app: hears its owner in direct messages only unless channels are switched on, whatever Slack sends it, and says which bot it is', async (t) => {
  const { slack, socket, heard, surface } = await start(t);
  assert.deepEqual(surface.paths, [], 'no web address');
  socket.deliver(slack.dmFrom('U8', 'a stranger'));
  socket.deliver(slack.mention('U8', 'a stranger in a channel'));
  socket.deliver(slack.dmFrom('U7', 'a bot', { bot_id: 'B9' }));
  socket.deliver(slack.event({ type: 'app_mention', channel: 'C1', user: 'U7', text: 'other team', team: 'T2' }));
  socket.deliver(slack.dmFrom('U7', 'hello'));
  socket.deliver(slack.mention('U7', 'and here', { thread_ts: '1.5' }));
  await until(() => heard.length === 1, 'one');
  await until(() => socket.pending.size === 0, 'all given back, those that are ignored too');
  assert.equal(heard.length, 1, 'not the mention in a channel');
  const [dm] = heard;
  assert.deepEqual([dm.kind, dm.surface, dm.workspaceId, dm.externalUserId, dm.private, dm.text], ['message', 'slack', 'T1', 'U7', true, 'hello']);
  assert.deepEqual([dm.botId, dm.userId, dm.gen, dm.via], [BOT, OWNER, 3, 'slack:AOWN']);
  assert.match(dm.dedupeKey, /^slack:AOWN:event:Ev/);
  assert.equal(slack.messages.length, 0);
});

test('own app: with channels switched on it hears its owner where it is mentioned, and nobody else; switched off, nothing more', async (t) => {
  let on = true;
  let asked = 0;
  const { slack, socket, heard, surface } = await start(t, { own: { channels: async () => { asked += 1; return on; } } });
  socket.deliver(slack.mention('U8', 'a stranger'));
  socket.deliver(slack.event({ type: 'app_mention', channel: 'C1', user: 'U7', text: 'other team', team: 'T2' }));
  socket.deliver(slack.event({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U7', text: 'not to the bot' }));
  socket.deliver(slack.mention('U7', 'and here', { thread_ts: '1.5' }));
  await until(() => heard.length === 1 && socket.pending.size === 0, 'the mention');
  const [at] = heard;
  assert.deepEqual([at.private, at.text, at.threadId, at.channelId, at.externalUserId], [false, 'and here', '1.5', 'C1', 'U7']);
  assert.equal(asked, 1, 'a stranger never gets as far as the switch');
  on = false;
  socket.deliver(slack.mention('U7', 'once more'));
  socket.deliver(slack.dmFrom('U7', 'hello'));
  await until(() => heard.length === 2 && socket.pending.size === 0, 'the direct message');
  assert.equal(heard[1].text, 'hello');
  assert.equal(await surface.inChannels(), false, 'the switch, for who posts in one unasked');
});

test('own app: somebody else it lets in is heard only where they mention it in a channel, and marked', async (t) => {
  let on = true;
  const hears = async (id) => (id === 'U7' ? 'owner' : { rev: 4 });
  const { slack, socket, heard, surface } = await start(t, { own: { hears, channels: async () => on } });
  slack.scopes.push('channels:read');
  const other = (e, more) => slack.event({ type: 'app_mention', channel: 'C1', user: 'U8', ...e }, more);
  socket.deliver(slack.dmFrom('U8', 'in private'));
  socket.deliver(slack.event({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U8', text: 'not to the bot' }));
  socket.deliver(slack.mention('U8', 'a bot', { bot_id: 'B9' }));
  socket.deliver(other({ text: 'other company', user_team: 'T2' }));
  socket.deliver(other({ text: 'shared channel, only said where it happened', team: 'T1' }, { is_ext_shared_channel: true }));
  slack.rooms.C3 = { is_ext_shared: true };
  socket.deliver(other({ text: 'shared, says the channel only', channel: 'C3' }));
  socket.deliver(slack.mention('U8', 'hello'));
  socket.deliver(slack.mention('U7', 'and me'));
  await until(() => heard.length === 2 && socket.pending.size === 0, 'both');
  assert.deepEqual(heard.map((m) => [m.text, m.externalUserId, m.guest, m.private]).sort(), [['and me', 'U7', undefined, false], ['hello', 'U8', { rev: 4 }, false]]);
  socket.deliver(other({ text: 'shared channel, one of us', user_team: 'T1' }, { is_ext_shared_channel: true }));
  await until(() => heard.length === 3, 'a colleague in a shared channel');
  on = false;
  socket.deliver(slack.mention('U8', 'off'));
  await until(() => socket.pending.size === 0, 'given back');
  assert.equal(heard.length, 3);
  await assert.rejects(surface.dm({ externalUserId: 'U8' }, 'hi'), 'and it still opens no direct message with them');
  assert.equal(slack.messages.length, 0);
});

test('own app: somebody else\'s words come with names for who they mention, the bot too; who Slack won\'t name stays an id', async (t) => {
  const { slack, socket, heard } = await start(t, { own: { hears: async (id) => (id === 'U7' ? 'owner' : { rev: 4 }), channels: async () => true } });
  slack.scopes.push('channels:read');
  Object.assign(slack.names, { UOWN: 'Scout', U9: 'Dana' });
  socket.deliver(slack.mention('U8', 'does <@U9|d> like <@UOWN> or <@U404>?'));
  await until(() => heard.length === 1 && socket.pending.size === 0, 'heard');
  assert.equal(heard[0].text, 'does @Dana like @Scout or <@U404>?');
  socket.deliver(slack.mention('U7', 'and <@U9>?'));
  await until(() => heard.length === 2, 'the owner');
  assert.equal(heard[1].text, 'and <@U9>?', 'as before: a bot of the owner\'s may use the id');
});

test('own app: what names no bot is said with the bot\'s own picture, and without one when that can\'t be found', async (t) => {
  let face = async () => ({ name: 'Notes', avatarUrl: 'https://a.example/x.png' });
  const { slack, surface } = await start(t, { listen: false, own: { face: () => face() } });
  const to = { channelId: 'C1', threadId: '1.5' };
  await surface.reply(to, 'hi');
  await surface.reply(to, 'hi', { small: 'Nobody asked me.' });
  face = async () => { throw new Error('database away'); };
  await surface.reply(to, 'hi');
  await surface.whisper({ ...to, externalUserId: 'U7' }, 'only you'); // said all the same
  assert.equal(slack.calls.at(-1)[1].icon_url, undefined);
  const before = slack.calls.length;
  for (const externalUserId of [undefined, null, '']) await assert.rejects(surface.whisper({ ...to, externalUserId }, 'only you'), /needs the person/);
  assert.equal(slack.calls.length, before, 'without the person it is for, it is not said at all, least of all to everybody');
  assert.deepEqual(slack.calls.filter(([m]) => m === 'chat.postMessage').map(([, b]) => [b.icon_url, b.username]), [['https://a.example/x.png', undefined], ['https://a.example/x.png', undefined], [undefined, undefined]]);
});

test('own app: a channel is the company\'s alone only when Slack clearly says so, asked anew each time', async (t) => {
  const { slack, surface } = await start(t, { own: { channels: async () => true } });
  const internal = () => surface.internal({ channelId: 'C2' });
  assert.equal(await internal(), false, 'without the scope it can\'t be told');
  slack.scopes.push('channels:read');
  const plain = { is_ext_shared: false, is_pending_ext_shared: false };
  for (const [room, yes] of [[plain, true], [{ is_ext_shared: true }, false], [{ ...plain, is_pending_ext_shared: true }, false], [{ ...plain, is_ext_shared: undefined }, false], [{ ...plain, is_pending_ext_shared: undefined }, false], [{ ...plain, is_pending_ext_shared: 'no' }, false], [{ ...plain, pending_shared: ['T9'] }, false], [{ ...plain, pending_connected_team_ids: ['T9'] }, false], [{ ...plain, pending_shared: 'T9' }, false], [{ ...plain, pending_shared: [], pending_connected_team_ids: [] }, true], [{ ...plain, is_mpim: true }, false], [{ ...plain, id: 'C9' }, false], [plain, true]]) {
    slack.rooms.C2 = room;
    assert.equal(await internal(), yes, JSON.stringify(room));
  }
});

test('own app: somebody else is never heard in a group\'s direct messages, nor where Slack won\'t say what it is', async (t) => {
  const { slack, socket, heard, logged } = await start(t, { own: { hears: async (id) => (id === 'U7' ? 'owner' : { rev: 4 }), channels: async () => true } });
  const infos = () => slack.calls.filter(([m]) => m === 'conversations.info').length;
  const given = async (e) => { socket.deliver(e); await until(() => socket.pending.size === 0, 'given back'); };
  await given(slack.mention('U8', 'no scope for it'));
  await given(slack.mention('U8', 'still none'));
  assert.deepEqual([heard.length, logged.filter(([, x]) => x?.others === 'no')], [0, [['slack install', { others: 'no', needed: 'channels:read' }]]], 'said once');
  slack.scopes.push('channels:read');
  for (const room of [{ is_mpim: true }, { is_mpim: true, is_channel: false, is_group: true }, { is_im: true, is_channel: false }, { is_channel: false }, { is_mpim: undefined }, { id: 'C9' }]) {
    slack.rooms.C2 = room;
    await given(slack.mention('U8', 'group', { channel: 'C2' }));
    assert.equal(heard.length, 0, JSON.stringify(room));
  }
  const n = infos();
  await given(slack.mention('U7', 'mine'));
  assert.deepEqual([heard.map((m) => m.text), infos()], [['mine'], n], 'the owner needs no such scope');
  slack.rooms.C2 = { is_channel: false, is_group: true };
  await given(slack.mention('U8', 'a private channel', { channel: 'C2' }));
  assert.equal(heard.at(-1).text, 'a private channel');
});

test('own app: a reply for one person names them first, and its words tell nobody else', async (t) => {
  const { slack, surface } = await start(t, { listen: false });
  const to = { channelId: 'C1', threadId: '1.5' };
  await surface.reply(to, 'ask <!channel> & <@U9>', { mention: 'U7', single: true });
  assert.equal(slack.messages.at(-1).text, '<@U7> ask &lt;!channel&gt; &amp; &lt;@U9&gt;');
  const { length } = slack.messages;
  for (const mention of ['U7> <!channel', '!channel', 'u7']) await assert.rejects(surface.reply(to, 'x', { mention }), { refused: true });
  assert.equal(slack.messages.length, length);
});

test('own app: last is asked before every request, and stops it', async (t) => {
  let asked = 0;
  let ok = true;
  const { slack, surface } = await start(t, { listen: false });
  slack.statusShown = true;
  const last = async () => { asked += 1; if (!ok) throw new Error('switched off'); };
  const to = { channelId: 'C1', threadId: '1.5' };
  const stop = await surface.working(to, { last });
  assert.equal(asked, 1);
  await surface.reply(to, 'hello', { last, single: true });
  assert.equal(asked, 2);
  ok = false;
  await assert.rejects(surface.reply(to, 'too late', { last, single: true }), /switched off/);
  await assert.rejects(surface.working(to, { last }), /switched off/);
  await stop();
  assert.deepEqual(slack.messages.map((m) => m.text), ['hello']);
  assert.deepEqual(slack.statuses.map((s) => s.status), ['is thinking…', ''], 'and what was shown is still taken away');
});

test('own app: a switch that could not be read is not off: Slack sends the mention again', async (t) => {
  let n = 0;
  const { slack, socket, heard } = await start(t, { own: { channels: async () => { n += 1; if (n === 1) throw new Error('no database'); return true; } } });
  socket.deliver(slack.mention('U7', 'hello'));
  await until(() => heard.length === 1 && socket.pending.size === 0, 'sent again and heard');
  assert.equal(n, 2);
});

test('own app: without hears nobody is heard', async (t) => {
  const { slack, socket, heard } = await start(t, { own: { hears: undefined } });
  socket.deliver(slack.dmFrom('U7', 'hello'));
  await until(() => socket.pending.size === 0, 'given back');
  assert.equal(heard.length, 0);
});

test('own app: an event is given back only once it was handled, and comes again after a drop', async (t) => {
  let away = 2;
  const got = [];
  const { slack, socket, logged } = await start(t, { onIncoming: async (m) => { if (away-- > 0) throw new Error('database away'); got.push(m.text); } });
  socket.deliver(slack.dmFrom('U7', 'one'));
  socket.deliver(slack.dmFrom('U7', 'two'));
  await until(() => socket.pending.size === 0, 'both');
  assert.deepEqual(got, ['one', 'two'], 'in order');
  socket.cut();
  socket.deliver(slack.dmFrom('U7', 'while away'));
  await until(() => got.length === 3 && socket.pending.size === 0, 'sent again');
  assert.equal(socket.opened, 2);
  assert.ok(!JSON.stringify(logged).match(/one|two|while away|ticket|xapp|xoxb/), 'the log has no words, address or token');
});

test('own app: what could not be handled is never given back', async (t) => {
  const { slack, socket, logged } = await start(t, { live: { waitMs: 1 }, onIncoming: async () => { throw new Error('no'); } });
  socket.deliver(slack.dmFrom('U7', 'one'));
  await until(() => logged.some(([x]) => x === 'slack event given up'), 'given up');
  await pause(20);
  assert.equal(socket.pending.size, 1);
});

test('own app: a database that is away is not an installation that is over', async (t) => {
  const { slack, socket, state, texts, over } = await start(t);
  state.fence = new Error('connection refused');
  socket.deliver(slack.dmFrom('U7', 'kept'));
  await pause(15);
  assert.equal(socket.pending.size, 1);
  state.fence = null;
  await until(() => texts().length === 1, 'heard later');
  assert.deepEqual(over, []);
});

test('own app: when Slack asks for a new connection the old one stays until the new one is there', async (t) => {
  const { slack, socket, texts } = await start(t);
  socket.tell({ type: 'disconnect', reason: 'refresh_requested' });
  await until(() => socket.opened === 2 && socket.connections() === 1, 'replaced');
  socket.deliver(slack.dmFrom('U7', 'after'));
  await until(() => texts().length === 1, 'heard');
  await pause(60);
  assert.equal(socket.opened, 2, 'and only once');
});

test('own app: a connection that never greets is replaced', async (t) => {
  const { socket } = await start(t);
  socket.quiet = true;
  socket.cut();
  await until(() => socket.opened >= 3, 'tried again');
  socket.quiet = false;
  await until(() => socket.connections() === 1 && socket.opened >= 4, 'connected');
});

for (const [why, spoil, reason] of [
  ['the bot token was taken back', (x) => { x.socket.errors['auth.test'] = 'token_revoked'; x.socket.cut(); }, 'token_revoked'],
  ['the app token was taken back', (x) => { x.socket.errors['apps.connections.open'] = 'invalid_auth'; x.socket.cut(); }, 'invalid_auth'],
  ['Socket Mode was switched off', (x) => x.socket.tell({ type: 'disconnect', reason: 'link_disabled' }), 'link_disabled'],
  ['the app was removed', (x) => { x.socket.errors['auth.test'] = 'account_inactive'; x.socket.deliver(x.slack.event({ type: 'app_uninstalled' })); }, 'account_inactive'],
  ['the bot token was revoked', (x) => { x.socket.errors['auth.test'] = 'token_revoked'; x.socket.deliver(x.slack.event({ type: 'tokens_revoked', tokens: { bot: ['UOWN'] } })); }, 'token_revoked'],
  ['it is another app', (x) => { x.socket.helloAs = 'AOTHER'; x.socket.cut(); }, 'wrong_app'],
  ['the bot was unlinked', (x) => { x.state.fence = fenced(); x.socket.cut(); }, 'fenced'],
]) test(`own app: it ends for good when ${why}`, async (t) => {
  const x = await start(t);
  spoil(x);
  await until(() => x.over.length, 'told');
  const { opened } = x.socket;
  await pause(80);
  assert.deepEqual(x.over, [reason]);
  assert.equal(x.socket.opened, opened, 'not tried again');
  await until(() => x.socket.connections() === 0, 'closed');
});

test('own app: news of an earlier installation that comes late does not end the one that works', async (t) => {
  const { slack, socket, texts, over } = await start(t);
  // The app was removed and installed again: Slack sends what was never given back to the new connection.
  socket.deliver(slack.event({ type: 'app_uninstalled' }));
  socket.deliver(slack.event({ type: 'tokens_revoked', tokens: { bot: ['UOWN'] } }));
  socket.deliver(slack.dmFrom('U7', 'still there?'));
  await until(() => texts().length === 1 && socket.pending.size === 0, 'heard, and all given back');
  assert.deepEqual(over, []);
  assert.equal(socket.connections(), 1);
});

test('own app: while Slack will not say whether it was removed, it is neither over nor given back', async (t) => {
  const { slack, socket, over } = await start(t);
  socket.errors['auth.test'] = 'internal_error';
  socket.deliver(slack.event({ type: 'app_uninstalled' }));
  await pause(15);
  assert.deepEqual([over, socket.pending.size], [[], 1]);
  socket.errors['auth.test'] = 'account_inactive';
  await until(() => over.length, 'told');
  assert.deepEqual(over, ['account_inactive']);
});

test('own app: Slack being away is not the end', async (t) => {
  const { socket, over } = await start(t);
  socket.errors['auth.test'] = 'internal_error';
  socket.cut();
  await pause(40);
  delete socket.errors['auth.test'];
  await until(() => socket.connections() === 1, 'back');
  assert.deepEqual(over, []);
});

test('own app: stop() finishes and gives back what is being handled, and leaves the rest to Slack', async (t) => {
  let go;
  const got = [];
  const { slack, socket, stop } = await start(t, { onIncoming: async (m) => { await new Promise((r) => { go = r; }); got.push(m.text); } });
  socket.deliver(slack.dmFrom('U7', 'now'));
  const second = socket.deliver(slack.dmFrom('U7', 'next'));
  await until(() => go, 'started');
  const stopped = stop();
  go();
  await stopped;
  await until(() => socket.connections() === 0, 'closed');
  assert.deepEqual(got, ['now']);
  assert.deepEqual([...socket.pending.keys()], [second]);
});

test('own app: it speaks as itself with the bot\'s picture, opens a direct message with its owner only, and sends nothing once unlinked', async (t) => {
  const { slack, surface, state } = await start(t, { listen: false });
  const to = { channelId: 'C1', threadId: '1.5' };
  await surface.reply({ ...to, as: { name: 'Notes', avatarUrl: 'https://a.example/x.png', icon: 'robot_face' } }, 'hi');
  await surface.reply({ ...to, as: { name: 'Notes', icon: 'robot_face' } }, 'plain');
  const posts = slack.calls.filter(([m]) => m === 'chat.postMessage').map(([, b]) => b);
  assert.deepEqual(posts.map((b) => [b.username, b.icon_url, b.icon_emoji]), [[undefined, 'https://a.example/x.png', undefined], [undefined, undefined, undefined]]);
  await assert.rejects(surface.dm({ externalUserId: 'U8' }, 'hello'), { refused: true });
  await surface.dm({ externalUserId: 'U7' }, 'your link');
  assert.equal(slack.messages.at(-1).text, 'your link');
  state.fence = fenced();
  const before = slack.calls.length;
  await assert.rejects(surface.reply(to, 'late'), { fenced: true });
  await assert.rejects(surface.recent({ ...to, externalUserId: 'U7', react: { channelId: 'C1', messageId: '9.9' } }), { fenced: true });
  assert.equal(slack.calls.length, before);
});

// Every request asks: fence, claim, fence. The one that is held is given by its place in that order.
for (const [what, held, ms, requests] of [
  ['the claim is lost while the fence is asked', 0, 20, 0], ['the app is unlinked while the claim is asked', 1, 20, 0], ['the claim is lost while the last fence is slow', 2, 1100, 0],
  ['the claim is lost while the fence is asked, for a request Slack wants again', 4, 20, 1], ['the app is unlinked while the claim is asked, for a request Slack wants again', 5, 20, 1],
]) {
  test(`own app: nothing is sent when ${what}`, async (t) => {
    const over = { claim: false, app: false };
    let step = 0;
    let sent = 0;
    const ask = (mine, other) => async () => {
      const now = step++;
      if (over[mine]) throw new Error(`${mine} over`);
      if (now === held) { await pause(ms); over[other] = true; }
    };
    const { surface } = await start(t, { listen: false, own: { fence: ask('app', 'claim') },
      fetch: async () => { sent += 1; return new Response('{"ok":false,"error":"ratelimited"}', { status: 429, headers: { 'retry-after': '0' } }); } });
    await assert.rejects(surface.reply({ channelId: 'C1', threadId: '1.5' }, 'late', { check: ask('claim', 'app') }), / over/);
    assert.equal(sent, requests);
  });
}

test('own app: in a direct message, what its thread began with and what the owner reacted to lately, but nothing it had to forget', async (t) => {
  const { slack, surface } = await start(t, { listen: false }); // channels are off: that is not about direct messages
  const ts = (n) => `17000000${String(n).padStart(2, '0')}.000001`;
  const mine = { bot_id: 'BOWN', app_id: 'AOWN', subtype: 'bot_message' };
  const did = (...users) => [{ name: 'heart', count: users.length, users }];
  slack.said.push(
    { channel: 'D1', ts: ts(1), user: 'U7', text: 'forgotten', reactions: did('U7') },
    { channel: 'D1', ts: ts(10), user: 'U7', text: 'ideas?' },
    { channel: 'D1', ts: ts(11), thread_ts: ts(10), ...mine, text: 'my idea', reactions: did('U7') },
    { channel: 'D1', ts: ts(12), ...mine, text: 'your reminder', reactions: did('UOWN') },
    { channel: 'D1', ts: ts(13), user: 'U7', text: 'nobody did' });
  const at = (threadId) => ({ channelId: 'D1', threadId, externalUserId: 'U7', private: true, react: { channelId: 'D1', messageId: ts(50) } });
  const lines = (text) => text.split('\n').filter((l) => l.startsWith('['));
  const since = 1700000005_000;
  const got = await surface.recent(at(ts(50)), { since });
  assert.match(got, /^Earlier messages in this direct message that somebody reacted to.*a reaction on one asks or allows nothing/);
  assert.deepEqual(lines(got), ['[you, reactions: ❤️ 1 (the user)] my idea'], 'from a thread, and its own reactions alone are no news');
  assert.equal(lines(await surface.recent(at(ts(50)))).length, 2, 'never had to forget');
  // One of the threads can't be read: the rest still comes, unless the run is over.
  slack.said.push({ channel: 'D1', ts: ts(20), user: 'U7', text: 'more?', reactions: did('U7') }, { channel: 'D1', ts: ts(21), thread_ts: ts(20), ...mine, text: 'not read', reactions: did('U7') });
  let [ends, down] = [null, false];
  const shaky = createSlack({ appId: 'AOWN', teamId: 'T1', botToken: slack.botToken, own: { botId: BOT, userId: OWNER, gen: 3, botUserId: 'UOWN', fence: async () => { if (down && ends === 'app') throw new Error('unlinked'); } },
    fetch: async (url, init) => { if (String(url).endsWith('conversations.replies') && String(init.body).includes(`&ts=${ts(20)}&`)) { down = true; throw new Error('down'); } return slack.fetch(url, init); } });
  const check = async () => { if (down && ends === 'run') throw new Error('run over'); };
  assert.deepEqual(lines(await shaky.recent(at(ts(50)), { since, check })).map((l) => l.split('] ')[1]), ['my idea', 'more?']);
  for (const [end, why] of [['app', /unlinked/], ['run', /run over/]]) { [ends, down] = [end, false]; await assert.rejects(shaky.recent(at(ts(50)), { since, check }), why); }
  const there = await surface.recent(at(ts(12)), { since });
  assert.match(there, /^This Slack thread began with this message.*\n<<<\n\[you.*\] your reminder\n>>>$/);
  assert.deepEqual(lines(await surface.recent(at(ts(10)), { since })), ['[<@U7>, the user] ideas?', '[you, reactions: ❤️ 1 (the user)] my idea']);
  assert.equal(await surface.recent(at(ts(1)), { since }), null, 'a thread from before that');
  assert.equal(await surface.recent(at(ts(10)), { since: NaN }), null, 'not known since when');
  await surface.current(at(ts(50)));
});

test('own app: earlier messages say which ones are its own', async (t) => {
  const { slack, surface } = await start(t, { listen: false, own: { channels: async () => true } });
  slack.scopes = READS;
  slack.names = { U8: 'Dana' };
  slack.said.push({ channel: 'C1', ts: '1700000000.000001', user: 'U8', text: 'where?' }, { channel: 'C1', ts: '1700000000.000002', bot_id: 'BOWN', app_id: 'AOWN', subtype: 'bot_message', text: 'there' },
    { channel: 'C1', ts: '1700000000.000003', bot_id: 'B2', app_id: 'A2', username: 'you', subtype: 'bot_message', text: 'elsewhere' });
  const said = await surface.recent({ channelId: 'C1', threadId: '1700000000.000009', externalUserId: 'U7', react: { channelId: 'C1', messageId: '1700000000.000009' } });
  assert.match(said, /\[Dana <@U8>\] where\?\n\[you\] there\n\[a bot: you\] elsewhere/);
});

test('own app: it reads nobody else\'s messages until its owner adds that to the app, and asks again right before Claude is given them', async (t) => {
  const { slack, surface, state } = await start(t, { listen: false, own: { channels: async () => true } });
  slack.said.push({ channel: 'C1', ts: '1700000000.000001', user: 'U8', text: 'from somebody else' });
  const at = { channelId: 'C1', threadId: '1700000000.000009', externalUserId: 'U7', react: { channelId: 'C1', messageId: '1700000000.000009' } };
  assert.ok(!ownManifest({ name: 'x' }).oauth_config.scopes.bot.some((s) => ['channels:history', 'groups:history', 'mpim:history'].includes(s)), 'not asked for');
  await assert.rejects(surface.recent(at), { needed: 'channels:history' });
  slack.scopes = READS;
  assert.match(await surface.recent(at), /from somebody else/);
  await surface.current(at);
  slack.scopes = [...OWN_SCOPES];
  await assert.rejects(surface.current(at), { needed: 'channels:history' }, 'switched off since');
  slack.scopes = READS;
  state.fence = fenced();
  await assert.rejects(surface.current(at), { fenced: true });
  await assert.rejects(surface.fence(), { fenced: true });
});

test('own app: with channels off, or the switch unreadable, a waiting mention reads nothing of the channel, and what was read before is not used', async (t) => {
  const at = { channelId: 'C1', threadId: '1700000000.000009', externalUserId: 'U7', react: { channelId: 'C1', messageId: '1700000000.000009' } };
  let on = true;
  let during = null;
  const asked = [];
  const { slack } = await start(t, { listen: false });
  const inner = slack.fetch;
  const watched = createSlack({ appId: 'AOWN', teamId: 'T1', botToken: slack.botToken,
    fetch: async (url, o) => { asked.push(String(url).split('/').at(-1)); const res = await inner(url, o); during?.(); return res; },
    own: { botId: BOT, userId: OWNER, gen: 3, botUserId: 'UOWN', fence: async () => {}, channels: async () => { if (on === null) throw new Error('no database'); return on; } } });
  slack.scopes = READS;
  slack.said.push({ channel: 'C1', ts: '1700000000.000001', user: 'U8', text: 'from somebody else' });
  assert.match(await watched.recent(at), /from somebody else/);
  await watched.current(at);
  for (const off of [false, null]) {
    on = off;
    asked.length = 0;
    await assert.rejects(watched.recent(at), /switched off|no database/);
    await assert.rejects(watched.recent({ ...at, threadId: '1700000000.000001' }), /switched off|no database/);
    await assert.rejects(watched.current(at), /switched off|no database/);
    assert.deepEqual(asked, [], 'Slack is not asked at all');
    during = () => { on = off; };
    for (const read of ['recent', 'current']) { on = true; await assert.rejects(watched[read](at), /switched off|no database/, 'switched off while Slack answered'); }
    assert.ok(asked.every((x) => x === 'conversations.history') && asked.length === 2);
    during = null;
  }
});

test('own app: it must be told exactly whose it is', () => {
  const own = { botId: BOT, userId: OWNER, gen: 1, botUserId: 'UOWN', fence: async () => {} };
  const o = { appId: 'AOWN', teamId: 'T1', botToken: 'xoxb-x', own };
  assert.equal(createSlack(o).name, 'slack');
  for (const bad of [{ botId: 'x' }, { userId: undefined }, { gen: '1' }, { fence: undefined }, { botUserId: 'x' }]) assert.throws(() => createSlack({ ...o, own: { ...own, ...bad } }), TypeError);
  assert.throws(() => createSlack({ ...o, signingSecret: 's' }), TypeError);
  assert.throws(() => createSlack({ ...o, botToken: undefined }), TypeError);
  assert.throws(() => createSlack(o).listen(async () => {}), TypeError, 'the worker, without the app token, cannot listen');
});

test('tokens: both must be of one app with everything it needs', async (t) => {
  const { slack, socket } = await start(t, { listen: false });
  const both = { botToken: slack.botToken, appToken: socket.appToken };
  const look = (x = {}) => inspectTokens({ ...both, ...x }, { fetch: socket.fetch, trusted: socket.trusted, timeoutMs: 200 });
  assert.deepEqual(await look(), { appId: 'AOWN', teamId: 'T1', botUserId: 'UOWN', name: 'Notes' });
  for (const [x, code] of [[{ botToken: both.appToken }, 'bad_bot_token'], [{ appToken: both.botToken }, 'bad_app_token'], [{ botToken: 'xoxb-another-one' }, 'bad_bot_token'], [{ appToken: 'xapp-another-one' }, 'bad_app_token'], [{ botToken: undefined }, 'bad_bot_token']]) {
    await assert.rejects(look(x), (err) => err.refused && err.code === code && !/xoxb|xapp/.test(`${err.message}${err.stack}`), code);
  }
  socket.helloAs = 'AOTHER';
  await assert.rejects(look(), { refused: true, code: 'other_app' });
  socket.quiet = true;
  await assert.rejects(look(), (err) => !err.refused, 'no answer is not a bad token');
  slack.scopes = OWN_SCOPES.filter((s) => s !== 'im:history');
  await assert.rejects(look(), (err) => err.code === 'missing_scope' && err.missing.join() === 'im:history');
  socket.errors['auth.test'] = 'internal_error';
  await assert.rejects(look(), (err) => !err.refused);
});

test('the link opens Slack\'s page for a new app, filled in, with nothing secret or of ours in it', () => {
  const url = new URL(ownAppLink({ name: ' My  "notes" & <bot> ' }));
  assert.equal(url.origin + url.pathname, 'https://api.slack.com/apps');
  assert.equal(url.searchParams.get('new_app'), '1');
  const m = JSON.parse(url.searchParams.get('manifest_json'));
  assert.deepEqual(m, ownManifest({ name: 'My "notes" & <bot>' }));
  assert.deepEqual([m.display_information.name, m.settings.socket_mode_enabled, m.settings.event_subscriptions.request_url, m.oauth_config.scopes.bot], ['My "notes" & <bot>', true, undefined, [...OWN_SCOPES, 'files:read', 'emoji:read']]);
  const long = ownManifest({ name: '🐳'.repeat(100) });
  assert.deepEqual([[...long.display_information.name].length, [...long.features.bot_user.display_name].length], [35, 80]);
  assert.throws(() => ownManifest({ name: ' ' }), TypeError);
});

test('the app asks for nothing in channels', () => {
  const a = ownManifest({ name: 'x' });
  assert.deepEqual(a.settings.interactivity, { is_enabled: true }, 'but its buttons work');
  assert.ok(![...a.oauth_config.scopes.bot, ...a.settings.event_subscriptions.bot_events].some((s) => /mention|channels|groups|mpim/.test(s)));
});

test('only Slack\'s own addresses are connected to', () => {
  assert.ok(slackAddress('wss://wss-primary.slack.com/link/?ticket=1'));
  for (const bad of ['ws://wss.slack.com/', 'wss://slack.com.example/', 'wss://evilslack.com/', 'wss://a:b@wss.slack.com/', 'https://wss.slack.com/', '', undefined]) assert.equal(slackAddress(bad), false, String(bad));
});

test('the two tokens are kept as one secret, under a name of one installation', () => {
  const both = { botToken: 'xoxb-1', appToken: 'xapp-1' };
  assert.deepEqual(unpackTokens(packTokens(both)), both);
  for (const bad of [null, '', 'xoxb-1', '{}', '{"bot":"x"}', 'null']) assert.equal(unpackTokens(bad), null);
  assert.equal(ownTokenName({ userId: 'u', botId: 'b', appId: 'A1', gen: 2 }), 'slack/u/b/A1/2');
});

test('own app: people talking in a channel are told on only when joins() says so, with none of their words, once for each place', async (t) => {
  const places = [];
  let on = null;
  const { slack, socket, heard, logged } = await start(t, { own: { channels: async () => true, joins: (place) => { places.push(place); return on; } } });
  const say = (text, more) => socket.deliver(slack.event({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U8', text, ...more }));
  const idle = () => until(() => socket.pending.size === 0, 'given back');
  say('switched off');
  await idle();
  assert.deepEqual([heard, places], [[], ['C1']]);
  on = { rev: 2 };
  say('a bot', { bot_id: 'B9' });
  say('an edit', { subtype: 'message_changed' });
  say('other company', { user_team: 'T2' });
  say('<@UOWN> is a mention, which comes by itself');
  say('a group of people', { channel_type: 'mpim', channel: 'G2' });
  await idle();
  assert.equal(places.length, 1, 'nobody is asked about those');
  socket.deliver(slack.event({ type: 'message', channel_type: 'channel', channel: 'C9', user: 'U8', text: 'shared' }, { is_ext_shared_channel: true }));
  say('secret words', { ts: '5.1' });
  say('in a thread', { ts: '5.3', thread_ts: '5.2' });
  say('private', { channel_type: 'group', ts: '5.4' });
  await until(() => heard.length === 3, 'three');
  assert.deepEqual(heard[0], { kind: 'overheard', surface: 'slack', workspaceId: 'T1', botId: BOT, userId: OWNER, gen: 3, via: 'slack:AOWN', joins: on, place: 'C1', channelId: 'C1', threadId: '5.1', react: { channelId: 'C1', messageId: '5.1' } });
  assert.deepEqual([heard[1].place, heard[1].threadId, heard[1].react.messageId], ['C1:5.2', '5.2', '5.3']);
  assert.ok(!/secret words/.test(JSON.stringify([heard, logged])));
  assert.deepEqual(slack.calls.filter(([m]) => m !== 'auth.test'), [], 'and Slack is asked nothing');
});

test('own app: what people say in a channel is only passed on while the bot has a rule on every message', async (t) => {
  let follows = false;
  const { slack, socket, heard } = await start(t, { own: { channels: async () => true, follows: () => follows } });
  slack.names.U9 = 'Kim';
  const say = (text, more, body) => socket.deliver(slack.event({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U8', text, ...more }, body));
  const idle = () => until(() => socket.pending.size === 0, 'given back');
  say('no rule');
  await idle();
  assert.deepEqual(heard, []);
  follows = true;
  say('a bot', { bot_id: 'B9' });
  say('an edit', { subtype: 'message_changed' });
  say('other company', { user_team: 'T2' });
  say('shared', {}, { is_ext_shared_channel: true });
  say('<@UOWN> comes by itself');
  say('a group of people', { channel_type: 'mpim', channel: 'G2' });
  await idle();
  assert.deepEqual(heard, []);
  say('ask <@U9> &amp; co', { ts: '5.3', thread_ts: '5.2' });
  await until(() => heard.length === 1, 'heard');
  assert.deepEqual(heard[0], { kind: 'overheard', surface: 'slack', workspaceId: 'T1', botId: BOT, userId: OWNER, gen: 3, via: 'slack:AOWN', said: { externalUserId: 'U8', text: 'ask @Kim & co' }, place: 'C1:5.2', channelId: 'C1', threadId: '5.2', react: { channelId: 'C1', messageId: '5.3' } });
});

/** An own app that may read, and somebody talking in C1. */
async function listening(t, own) {
  const w = await start(t, { listen: false, own: { channels: async () => true, ...own } });
  w.slack.scopes.push('channels:history', 'channels:read');
  Object.assign(w.slack.names, { U7: 'Dana', U8: 'Sam', U9: 'Kim' });
  const say = (text, more = {}) => { const m = { channel: 'C1', ts: w.slack.ts(), user: 'U8', text, ...more }; w.slack.said.push(m); return m; };
  const at = (m, threadId = m.thread_ts ?? m.ts) => ({ surface: 'slack', channelId: m.channel, threadId, react: { channelId: m.channel, messageId: m.ts } });
  return { ...w, say, at };
}

test('own app: joining in reads the channel once, answers in the thread of the last thing said, and says who is who', async (t) => {
  const { slack, surface, say, at } = await listening(t);
  const first = say('which <@U9> &amp; port?');
  say('mine', { user: 'UOWN', bot_id: 'B1', app_id: 'AOWN' });
  say('build done', { user: undefined, bot_id: 'B2', username: 'CI', subtype: 'bot_message' });
  say('Dana joined', { user: 'U7', subtype: 'channel_join' });
  const last = say('ask <@U9>', { user: 'U7' });
  const heard = await surface.listenIn(at(first));
  assert.deepEqual(heard.chat, [{ from: 'Sam', text: 'which @Kim & port?' }, { you: true, text: 'mine' }, { bot: 'CI', text: 'build done' }, { from: 'Dana', text: 'ask @Kim' }]);
  assert.deepEqual([heard.to.threadId, heard.to.react.messageId], [last.ts, last.ts]);
  await heard.ready();
  await surface.reply(heard.to, 'try <8080>', { last: heard.ready, small: 'Nobody asked me.' });
  const [m] = slack.messages;
  assert.deepEqual([m.channel, m.thread, m.text], ['C1', last.ts, 'try &lt;8080&gt;\nNobody asked me.']);
  assert.deepEqual(m.blocks, [{ type: 'section', text: { type: 'mrkdwn', text: 'try &lt;8080&gt;' } }, { type: 'context', elements: [{ type: 'mrkdwn', text: 'Nobody asked me.' }] }]);
  const next = say('why?', { thread_ts: last.ts });
  assert.deepEqual((await surface.listenIn(at(next))).chat.map((x) => x.text), ['ask <@U9>', 'try <8080>', 'why?'], 'its own line under it is not shown to it');
  assert.ok(!(await surface.recent({ ...at(next), externalUserId: 'U7' })).includes('Nobody asked me'));
  slack.said.pop();
  assert.equal(await surface.listenIn(at(first)), null, 'it already answered that');
  await assert.rejects(heard.ready(), /nothing to join in on/, 'nor is it said twice');
});

test('own app: the link to a message', async (t) => {
  const { surface, slack, say, at } = await listening(t);
  const m = say('which port?');
  assert.equal(await surface.linkTo(at(m)), `https://acme.slack.com/archives/C1/p${m.ts.replace('.', '')}`);
  assert.deepEqual(slack.calls.at(-1), ['chat.getPermalink', { channel: 'C1', message_ts: m.ts }]);
  assert.equal(await surface.linkTo({ channelId: 'C1' }), null);
});

test('own app: the last thing it said in a thread, of its own words only, and never without leave to read', async (t) => {
  let on = true;
  const { slack, surface, say, at, state } = await listening(t, { channels: async () => on });
  const root = say('which port?');
  const to = at(root);
  const ask = () => at(say('why?', { thread_ts: root.ts }));
  const none = () => false;
  assert.equal(await surface.saidThere(ask(), none), null, 'it said nothing');
  await surface.reply(to, 'try <8080>\nor see x.dev or https://y.dev', { small: 'Nobody asked me.' });
  slack.said.at(-1).text = slack.said.at(-1).text.replace('x.dev', '<http://x.dev|x.dev>').replace('https://y.dev', '<https://y.dev>'); // as Slack gives it back
  say('no, 9090', { thread_ts: root.ts });
  say('9091', { thread_ts: root.ts, user: undefined, bot_id: 'B2' });
  const first = ask();
  assert.equal(await surface.saidThere(first, none), 'try <8080>\nor see x.dev or https://y.dev');
  await surface.reply(to, 'because', {});
  assert.equal(await surface.saidThere(first, none), 'try <8080>\nor see x.dev or https://y.dev', 'not what it said after the question');
  const q = ask();
  assert.equal(await surface.saidThere(q, none), 'because');
  assert.equal(await surface.saidThere(q, (text) => text === 'because'), 'try <8080>\nor see x.dev or https://y.dev', 'what is known is passed over');
  slack.calls.length = 0;
  assert.equal(await surface.saidThere(to, none), null, 'a message that starts a thread has nothing before it');
  assert.deepEqual(slack.calls, []);
  slack.slowDown(1);
  await assert.rejects(surface.saidThere(q, none), /ratelimited|429/);
  assert.equal(slack.calls.length, 1, 'an answer waits for no second try');
  slack.threadEnd = { response_metadata: { next_cursor: 'more' } };
  assert.equal(await surface.saidThere(q, none), null, 'the last of it is not there');
  slack.threadEnd = {};
  on = false;
  slack.calls.length = 0;
  await assert.rejects(surface.saidThere(q, none), /switched off/);
  assert.deepEqual(slack.calls, []);
  on = true;
  state.fence = fenced();
  await assert.rejects(surface.saidThere(q, none), /over/);
  state.fence = null;
  slack.scopes.splice(slack.scopes.indexOf('channels:history'), 1);
  assert.equal(await surface.saidThere(q, none), null, 'the owner did not let it read');
});

test('own app: joining in on a thread reads that thread, and stays in it', async (t) => {
  const { slack, surface, say, at } = await listening(t);
  const root = say('the plan');
  say('elsewhere');
  const reply = say('and who does it?', { thread_ts: root.ts, user: 'U7' });
  const heard = await surface.listenIn(at(reply));
  assert.deepEqual([heard.chat.map((m) => m.text), heard.to.threadId], [['the plan', 'and who does it?'], root.ts]);
  await surface.reply(heard.to, 'me', { last: heard.ready, small: 'x' });
  assert.equal(slack.messages[0].thread, root.ts);
  assert.equal(await surface.listenIn(at(reply)), null, 'never twice in a row');
  const again = await surface.listenIn(at(say('and when?', { thread_ts: root.ts })));
  slack.threadEnd = { response_metadata: { next_cursor: 'more' } };
  assert.equal(await surface.listenIn(at(reply)), null, 'there is more of it, whatever has_more says');
  await assert.rejects(again.ready(), /nothing to join in on/, 'also in the last check');
  slack.threadEnd = { response_metadata: { next_cursor: '' } };
  await again.ready();
  for (let i = 0; i < 1000; i++) say('more', { thread_ts: root.ts });
  assert.equal(await surface.listenIn(at(reply)), null, 'too long to be read to its end');
});

test('own app: nothing to join in on after a bot, a mention of one, no words, somebody from elsewhere, or where it is not a channel of this workspace alone', async (t) => {
  const { slack, surface, say, at } = await listening(t);
  slack.bots.push('U66');
  for (const more of [{ user: undefined, bot_id: 'B2' }, { user: 'UOWN', bot_id: 'B1' }, { text: 'hey <@UOWN>' }, { text: 'hey <@U66>' }, { text: ' ' }, { team: 'T2' }]) {
    const m = say('hello', more);
    assert.equal(await surface.listenIn(at(m)), null, JSON.stringify(more));
  }
  const m = say('hello');
  for (const room of [{ is_mpim: true }, { is_ext_shared: true }, { is_pending_ext_shared: true }, { is_channel: false }]) {
    slack.rooms.C1 = room;
    slack.calls.length = 0;
    assert.equal(await surface.listenIn(at(m)), null, JSON.stringify(room));
    assert.ok(!slack.calls.some(([x]) => x === 'conversations.history'), 'and it is not read');
  }
  slack.rooms = {};
  assert.equal(await surface.listenIn({ channelId: 'D7', threadId: '1', react: { channelId: 'D7', messageId: '1' } }), null, 'a direct message');
  assert.ok(await surface.listenIn(at(m)));
  const asks = say('is <@U9> here?');
  slack.scopes.splice(slack.scopes.indexOf('users:read'), 1);
  assert.equal(await surface.listenIn(at(asks)), null, 'who may be a bot is left alone');
});

test('own app: once joining in is switched off nothing more is read, also not by the last check or a retry', async (t) => {
  const { slack, surface, say, at } = await listening(t);
  let left = Infinity;
  const check = async () => { if (left-- <= 0) throw Object.assign(new Error('switched off'), { refused: true }); };
  const o = { check, last: check };
  const m = say('hello?');
  const heard = await surface.listenIn(at(m), o);
  await heard.ready();
  left = 0;
  slack.calls.length = 0;
  await assert.rejects(heard.ready());
  await assert.rejects(surface.reply(heard.to, 'late', { last: heard.ready, small: 'x' }));
  assert.deepEqual([slack.calls, slack.messages], [[], []], 'Slack is asked nothing');
  for (const from of [() => surface.listenIn(at(m), o), () => heard.ready().then(() => 'ready')]) {
    left = 2; // those before the first try
    slack.slowDown(1);
    slack.calls.length = 0;
    assert.equal(await from().catch(() => null), null);
    assert.ok(!slack.calls.some(([x]) => x.startsWith('conversations.') && x !== 'conversations.info'), 'not read after it was told to wait');
    slack.slowDown(0);
  }
});

test('own app: a bot spoke, the message is gone, or the channel may no longer be read since: it isn\'t said', async (t) => {
  let on = true;
  const { slack, surface, say, at, state } = await listening(t, { channels: async () => on });
  const now = async () => { const m = say('hello?'); return surface.listenIn(at(m)); };
  const no = async (h) => { await assert.rejects(surface.reply(h.to, 'late', { last: h.ready, small: 'x' })); };
  let h = await now();
  say('a person is fine');
  await h.ready();
  say('a bot', { user: undefined, bot_id: 'B2' });
  await no(h);
  h = await now();
  slack.said.pop();
  await no(h);
  const early = say('withdrawn later');
  h = await now();
  for (let i = 0; i < 30; i++) say('people go on');
  await h.ready();
  slack.said.splice(slack.said.indexOf(early), 1);
  await no(h);
  for (const which of [1, 2]) { // the last thing said, and the one before it
    h = await now();
    slack.said.splice(-which, 1, { ...slack.said.at(-which), text: `changed ${which}` });
    await no(h);
  }
  h = await now();
  slack.rooms.C1 = { is_ext_shared: true };
  await no(h);
  slack.rooms = {};
  h = await now();
  on = false;
  await no(h);
  await assert.rejects(surface.listenIn(h.to), /switched off/);
  on = true;
  h = await now();
  state.fence = fenced();
  await no(h);
  assert.equal(slack.messages.length, 0);
});

test('own app: a file in a channel is not given once channels are off or the app is unlinked, also while it came; nothing is then asked of Slack', async (t) => {
  for (const [what, later] of [['channels', false], ['channels', true], ['fence', false], ['fence', true]]) {
    const { slack } = await start(t, { listen: false });
    slack.scopes = [...READS, 'files:read'];
    const to = { channelId: 'C1', react: { channelId: 'C1', messageId: '90.1' } };
    let on = true;
    const asked = [];
    const surface = createSlack({ appId: 'AOWN', teamId: 'T1', botToken: slack.botToken,
      fetch: async (url, o) => { asked.push(url); const res = await slack.fetch(url, o); if (later && url.startsWith('https://files.')) on = false; return res; },
      own: { botId: BOT, userId: OWNER, gen: 3, botUserId: 'UOWN', fence: async () => { if (what === 'fence' && !on) throw Object.assign(new Error('over'), { fenced: true }); }, channels: async () => what !== 'channels' || on } });
    const f = slack.file('a.png', Buffer.from('x'));
    slack.said.push({ channel: 'C1', ts: '90.1', user: 'U8', text: '', files: [f] });
    if (!later) on = false;
    await assert.rejects(surface.file(to, f), undefined, `${what} ${later}`);
    assert.equal(asked.some((u) => u.startsWith('https://files.')), later, `${what} ${later}`);
    on = true;
    if (!later) assert.deepEqual(await surface.file(to, f), Buffer.from('x'), 'control');
  }
});

test('own app: a press on a card only its owner sees is given back at once, and decides only after its buttons went', async (t) => {
  const seen = [];
  const order = [];
  const { slack, socket, surface, stop, logged, state } = await start(t, { listen: false });
  const card = async () => { await surface.cardAlone({ workspaceId: 'T1', channelId: 'C1', threadId: '1.0', externalUserId: 'U7' }, 'Keep it?', [{ action: 'yes', label: 'Allow once' }]); return slack.messages.at(-1); };
  let give = async () => ({ later: async () => { order.push(at.text); return { text: 'Kept.' }; } });
  const end = surface.listen(async () => {}, { onPress: async (m) => { seen.push(m); return give(); } });
  t.after(end);
  await until(() => logged.some(([x]) => x === 'slack connected'), 'connected');
  const at = await card();
  assert.deepEqual([at.only, at.channel, at.thread, at.blocks.at(-1).elements[0].action_id], ['U7', 'C1', '1.0', 'yes']);
  socket.press(slack.press('U7', 'yes', at));
  await until(() => at.text === 'Kept.', 'told');
  assert.equal(socket.pending.size, 0, 'given back');
  assert.match(order[0], /One moment/, 'the buttons were gone before it was decided');
  assert.ok(!at.blocks.some((b) => b.type === 'actions'));
  const [m] = seen;
  assert.deepEqual([m.kind, m.action, m.externalUserId, m.via, m.botId, m.userId, m.gen, m.message.channelId], ['press', 'yes', 'U7', 'slack:AOWN', BOT, OWNER, 3, 'C1']);
  assert.ok(!JSON.stringify(seen).includes('hooks.slack.com') && !JSON.stringify(logged).includes('hooks.slack.com'), 'the address is a credential');
  // Slack takes nothing at that address any more: nothing is decided.
  const late = await card();
  slack.gone = true;
  socket.press(slack.press('U7', 'yes', late));
  await until(() => logged.some(([x]) => x === 'could not answer a button'), 'logged');
  assert.equal(order.length, 1);
  slack.gone = false;
  // It was pressed long ago, or doesn't say when: Slack may have shown that it failed.
  for (const action of [{ action_ts: String(Date.now() / 1000 - 5) }, {}]) {
    const n = logged.length;
    socket.press(slack.press('U7', 'yes', late, { actions: [{ type: 'button', action_id: 'yes', ...action }] }));
    await until(() => logged.slice(n).some(([x]) => x === 'a button was pressed too long ago'), 'too late');
  }
  assert.deepEqual([order.length, late.text], [1, 'Keep it?']);
  // It fails: that is said, and nothing of why.
  give = async () => ({ later: async () => { throw new Error('secret'); } });
  socket.press(slack.press('U7', 'yes', late));
  await until(() => /could not finish/.test(late.text), 'told that it failed');
  // None of ours, or an installation that is over: nothing happens.
  give = async () => null;
  const same = await card();
  socket.press(slack.press('U7', 'other', same));
  await until(() => seen.length === 6 && !socket.pending.size, 'looked at');
  state.fence = fenced();
  socket.press(slack.press('U7', 'yes', { ...same }));
  await until(() => logged.filter(([x]) => x === 'could not answer a button').length === 2, 'refused');
  assert.deepEqual([seen.length, same.text], [6, 'Keep it?']);
  assert.ok(!JSON.stringify(logged).includes('secret'));
  await stop();
});

test('own app: a press is not held up by an event that takes long', async (t) => {
  let go;
  const { slack, socket, surface, logged } = await start(t, { listen: false });
  const pressed = [];
  t.after(surface.listen(() => new Promise((r) => { go = r; }), { onPress: async (m) => { pressed.push(m.action); return null; } }));
  await until(() => logged.some(([x]) => x === 'slack connected'), 'connected');
  socket.deliver(slack.dmFrom('U7', 'slow'));
  await until(() => go, 'busy');
  socket.press(slack.press('U7', 'yes', { channel: 'C1', ts: '1.1', only: 'U7' }));
  await until(() => pressed.length === 1 && socket.pending.size === 1, 'pressed');
  go();
});

test('own app: a card for one person is asked about once more after the last look at the app, before every try', async (t) => {
  const { slack, surface, state } = await start(t, { listen: false });
  let on = true;
  let looks = 0;
  const ask = async () => { if (!on) throw new Error('over'); };
  const send = (when) => {
    on = true;
    looks = 0;
    Object.defineProperty(state, 'fence', { configurable: true, get() { looks += 1; if (when(looks)) on = false; return null; } });
    return surface.cardAlone({ workspaceId: 'T1', channelId: 'C1', externalUserId: 'U7' }, 'Keep it?', [{ action: 'yes', label: 'Allow once' }], { check: ask, last: ask });
  };
  const posts = () => slack.calls.filter(([m]) => m === 'chat.postEphemeral').length;
  await send(() => false); // the first ever also asks Slack who it is
  await send(() => false);
  const all = looks;
  assert.equal(posts(), 2);
  await assert.rejects(send((n) => n === all), /over/); // switched off while that last look is on its way
  assert.equal(posts(), 2, 'nothing was sent');
  slack.slowDown(1);
  await assert.rejects(send((n) => n > all), /over/); // and while Slack has it wait and try again
  assert.equal(slack.messages.filter((m) => m.only).length, 2);
});
