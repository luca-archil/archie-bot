// How the contract suite drives the Discord surface: its real adapter, its own fake. Messages come over the live
// connection (listen), commands and button presses as signed interactions (receive). See ../README.md.
import { createDiscord } from '../../../packages/discord/src/index.js';
import { createFakeDiscord } from '../../../packages/discord/src/fake-discord.js';
import { generateKeyPairSync } from 'node:crypto';
import { REACTIONS } from '@archie/core';

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (ok, what) => { for (let i = 0; i < 500; i++) { if (await ok()) return; await pause(10); } throw new Error(`never happened: ${what}`); };

export async function make() {
  const fake = await createFakeDiscord().start();
  let broken = 0;
  const fetch = async (url, init) => (broken > 0 ? (broken--, new Response('{}', { status: 500 })) : fake.fetch(url, init));
  const heard = [];
  let surface; let stopListening = async () => {};
  const close = async () => { try { await stopListening(); } finally { await fake.stop(); } };
  try { // nothing may stay open if setup fails, whatever fails
    surface = createDiscord({ ...fake, fetch, typingMs: 30, live: { waitMs: 5, tickMs: 20, resumeMs: 400 } });
    stopListening = surface.listen(async (m) => { heard.push(m); });
    await until(fake.connected, 'connected');
  } catch (e) { await close().catch(() => {}); throw e; }
  const requests = new WeakMap();
  const get = (r) => surface.receive({ headers: r.headers, raw: Buffer.from(r.body) });
  const find = (ref) => fake.messages.find((m) => m.channel === ref.channelId && m.id === ref.messageId);
  let n = 0;
  const hearOne = async (say) => { const before = heard.length; const m = say(); await until(() => heard.length > before, 'heard'); return { m, incoming: heard[before] }; };

  return {
    surface,
    stop: close,
    user: () => String(5000 + ++n),
    room: { channelId: '300' },
    get fake() { return fake; },

    forged() {
      const good = fake.command('1', 'list');
      const now = Number(good.headers['x-signature-timestamp']); // the one it was signed with, not a new reading of the clock
      return {
        'another body': { ...good, body: good.body.replace('list', 'lust') },
        'another time': { ...good, headers: { ...good.headers, 'x-signature-timestamp': String(now - 1) } },
        'another key': fake.sign(good.body, now, generateKeyPairSync('ed25519').privateKey),
        old: fake.sign(good.body, now - 301 - 60), early: fake.sign(good.body, now + 301 + 60),
        'no signature': { ...good, headers: {} },
        'half a signature': { ...good, headers: { ...good.headers, 'x-signature-ed25519': 'ab' } },
        'not JSON': fake.sign('{'),
      };
    },
    receive: get,
    formShown: (body) => ({ data: body.data, linked: /\]\((.+)\)$/.exec(body.data.components.at(-1).content ?? '')?.[1],
      values: Object.fromEntries(body.data.components.filter((c) => c.component).map(({ component: c }) => [c.custom_id, c.options ? c.options.filter((o) => o.default).map((o) => o.value).join(' ') : c.value ?? ''])) }),
    submit: (user, shown, values) => fake.submit(user, shown.data, values),
    submitElsewhere: (user, shown) => fake.submit(user, shown.data, {}, { application_id: 'other' }),
    async hearInThread({ user, text }) {
      const { m: root } = await hearOne(() => fake.mention(user, 'start'));
      fake.channels.set(root.id, { id: root.id, type: 11, parent_id: '300' });
      const { incoming } = await hearOne(() => fake.mention(user, text, { channel_id: root.id }));
      return { incoming, expected: { channelId: '300', threadId: root.id } };
    },
    handshake: { request: () => fake.ping(), check: (r) => r.type === 1 },
    async hear(what, { user, text }) {
      if (what === 'command') { const request = fake.command(user, text); return { incoming: await get(request), request, again: () => get(request) }; }
      const { m, incoming } = await hearOne(() => (what === 'dm' ? fake.dmFrom(user, text) : fake.mention(user, text)));
      // The same event once more, as after a dropped connection.
      return { incoming, request: null, again: async () => { const before = heard.length; fake.again(m); await until(() => heard.length > before, 'heard again'); return heard[before]; } };
    },
    async press(user, action, ref) { const request = fake.press(user, action, { id: ref.messageId, channel: ref.channelId }); const incoming = await get(request); if (incoming) requests.set(incoming, request); return incoming; },
    pressAgain: (m) => get(requests.get(m)),
    ignored: {
      'a message from a bot': () => nothing(() => fake.dmFrom('9', 'x', { author: { id: '9', bot: true } })),
      'a message from a webhook': () => nothing(() => fake.dmFrom('9', 'x', { webhook_id: '4' })),
      'a notice that someone joined': () => nothing(() => fake.mention('9', 'x', { type: 7 })),
      'a channel message that does not mention us': () => nothing(() => fake.chat('9', 'x')),
      'a command for another app': async () => (await get(fake.command('9', 'x', { application_id: 'other' }))) === null,
      'a command of another name': async () => (await get(fake.command('9', 'x', { data: { type: 1, name: 'other' } }))) === null,
      'a press of another app': async (ref) => (await get(fake.press('9', 'a:1', { id: ref.messageId, channel: ref.channelId }, { application_id: 'other' }))) === null,
      'a press with no button id': async (ref) => (await get(fake.press('9', '', { id: ref.messageId, channel: ref.channelId }))) === null,
    },

    seen(ref) { const m = find(ref); return m ? { text: m.text, buttons: m.buttons.map((b) => ({ action: b.custom_id, label: b.label })), edits: m.edits.length } : null; },
    inConversation: (ref, incoming) => { const m = find(ref); return m?.channel === incoming.threadId || (m?.channel === incoming.channelId && (m.answers === incoming.threadId || incoming.threadId === incoming.channelId)); },
    topLevel: (ref) => find(ref)?.answers === undefined,
    audiences: (text) => fake.messages.filter((m) => m.text.includes(text)).map((m) => (m.channel.startsWith('77') ? `dm:${m.channel.slice(2)}` : 'room')),
    reactionsOn: (at) => fake.reactions.filter((r) => r.channel === at.channelId && r.message === at.messageId).map((r) => Object.entries(REACTIONS).find(([, e]) => e === r.emoji)?.[0] ?? r.emoji),
    count: () => fake.messages.length,
    slowDown: (times) => fake.slowDown(times),
    ghost: (room) => ({ channelId: room.channelId, messageId: '999999' }),
    pinging: { text: 'hi @everyone @here <@1>', pinged: () => fake.messages.some((m) => m.pings === 'all' || (m.pings?.parse?.length ?? 0) > 0) },
    shown: (request) => [fake.answerTo(request)],
    /** The acknowledgement a deferred command gets is private (flag 64), and so is its answer. */
    /** Every follow-up (a new message) after the acknowledgement is private; an edit of the original is as private as it. */
    shownPrivately: (request) => {
      const token = JSON.parse(request.body).token;
      const hooks = fake.calls.filter(([, path]) => path.startsWith(`/webhooks/${fake.appId}/${token}`));
      return hooks.length > 0 && hooks.every(([method, path, body]) => (method === 'PATCH' && path.endsWith('/messages/@original')) || (method === 'POST' && (body.flags & 64) === 64));
    },
    mark: () => fake.calls.length,
    /** For that press: a new follow-up with the private flag on its own interaction token, and nothing else changed: no edit of the shared card, no message in the room. */
    toldPrivately: (mark, user, press) => {
      const token = JSON.parse(requests.get(press).body).token;
      const after = fake.calls.slice(mark);
      const mine = after.filter(([, path]) => path.startsWith(`/webhooks/${fake.appId}/${token}`));
      return mine.length > 0 && mine.every(([method, , body]) => method === 'POST' && (body.flags & 64) === 64) &&
        after.every(([, path]) => path.startsWith('/webhooks/') || path.startsWith('/users/@me'));
    },
    quietSince: (mark) => fake.calls.slice(mark).every(([, path]) => !path.startsWith('/webhooks/') && !path.startsWith('/channels/')),
    opens: () => fake.calls.filter(([method, path]) => method === 'POST' && path === '/users/@me/channels').length,
    ephemeral: (body) => ((body.data?.flags ?? 0) & 64) === 64 || body.type === 6, // 6: nothing shown
    sends: () => fake.calls.filter(([method, path]) => method === 'POST' && /^\/channels\/\d+\/messages$/.test(path)).length,
    breakNext(times = 1) { broken = times; },
    statusTrace: () => fake.typing.map(() => 'typing'),
    /** Typing is sent again every 30 ms while it is on: once stopped, no more come. */
    stoppedWorking: async () => { const n = fake.typing.length; await pause(120); return fake.typing.length === n; },
    can: { mention: true, handshake: true, forged: true, retry: true, refusesEmptyCards: true, working: true, pinging: true, maxActionId: true, twoStepDm: true },
    allow() {},
    showStatus() {},
  };

  /** After the live connection took `m`, nothing came out: we wait for a message that does. */
  async function nothing(say) {
    const before = heard.length;
    say();
    const sentinel = fake.dmFrom('8', 'sentinel');
    await until(() => heard.some((h, i) => i >= before && h.text === 'sentinel'), 'sentinel');
    return heard.slice(before).every((h) => h.text === 'sentinel') && sentinel !== null;
  }
}
