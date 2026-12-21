// How the contract suite drives the Slack surface: its real adapter, its own fake. See ../README.md for the shape.
import { createSlack } from '../../../packages/slack/src/index.js';
import { createFakeSlack } from '../../../packages/slack/src/fake-slack.js';

const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); // what Slack does to the text of events
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const buttonsOf = (m) => (m.blocks ?? []).filter((b) => b.type === 'actions').flatMap((b) => b.elements.map((e) => ({ action: e.action_id, label: e.text.text })));

export async function make() {
  const fake = createFakeSlack();
  const surface = createSlack({ ...fake, fetch: fake.fetch });
  const get = (r) => surface.receive({ headers: r.headers, raw: Buffer.from(r.body) });
  const find = (ref) => fake.messages.find((m) => m.channel === ref.channelId && m.ts === ref.messageId);
  let n = 0;
  const press = async (user, action, ref) => { const m = find(ref); return get(fake.press(user, action, { channel: m.channel, ts: m.ts, thread: m.thread })); };

  return {
    surface,
    async stop() {},
    user: () => `U${1000 + ++n}`,
    room: { channelId: 'C1' },
    get fake() { return fake; },

    // Inbound
    forged() {
      const body = JSON.stringify({ type: 'url_verification', challenge: 'c' });
      const good = fake.sign(body, 'application/json');
      const now = Math.floor(Date.now() / 1000);
      return {
        'another body': { ...good, body: body.replace('"c"', '"d"') },
        'another time': { ...good, headers: { ...good.headers, 'x-slack-request-timestamp': String(now - 1) } },
        'another secret': createFakeSlack().sign(body, 'application/json'),
        old: fake.sign(body, 'application/json', now - 301 - 60), early: fake.sign(body, 'application/json', now + 301 + 60),
        'no signature': { ...good, headers: { 'x-slack-request-timestamp': String(now) } },
        'no time': { ...good, headers: { 'x-slack-signature': good.headers['x-slack-signature'] } },
        'half a signature': { ...good, headers: { ...good.headers, 'x-slack-signature': 'v0=ab' } },
        'not JSON': fake.sign('{', 'application/json'),
      };
    },
    receive: get,
    /** A message in a thread that already exists, in a room. */
    async hearInThread({ user, text }) {
      const root = await get(fake.mention(user, 'start'));
      return get(fake.mention(user, text, { thread_ts: root.threadId }));
    },
    handshake: { request: () => fake.sign(JSON.stringify({ type: 'url_verification', challenge: 'c-1' }), 'application/json'), check: (r) => r.challenge === 'c-1' },
    /** what: dm | mention | command. Returns the incoming, the request, and a way to deliver the same event again. */
    async hear(what, { user, text }) {
      const request = { dm: () => fake.dmFrom(user, esc(text)), mention: () => fake.mention(user, esc(text)), command: () => fake.command(user, text) }[what]();
      return { incoming: await get(request), request, again: () => get(request) };
    },
    press,
    ignored: {
      'a message from a bot': async () => (await get(fake.dmFrom(fake.botUserId ?? 'U9', 'x', { bot_id: 'B1' }))) === null,
      'an edited message': async () => (await get(fake.dmFrom('U9', 'x', { subtype: 'message_changed' }))) === null,
      'a message for another app': async () => (await get(fake.event({ type: 'message', channel_type: 'im', channel: 'DU9', user: 'U9', text: 'x' }, { api_app_id: 'A9' }))) === null,
      'a message from another workspace': async () => (await get(fake.event({ type: 'message', channel_type: 'im', channel: 'DU9', user: 'U9', text: 'x' }, { team_id: 'T9' }))) === null,
      'a channel message that does not mention us': async () => (await get(fake.event({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U9', text: 'x' }))) === null,
      'an event of another kind': async () => (await get(fake.event({ type: 'reaction_added', channel: 'C1', user: 'U9' }))) === null,
      'a command of another name': async () => (await get(fake.sign(new URLSearchParams({ api_app_id: fake.appId, team_id: fake.teamId, command: '/other', user_id: 'U9', trigger_id: 't', text: 'x' }).toString(), 'application/x-www-form-urlencoded'))) === null,
      'a press of another app': async (ref) => (await get(fake.press('U9', 'a:1', { channel: find(ref).channel, ts: find(ref).ts }, { api_app_id: 'A9' }))) === null,
      'a press with no button id': async (ref) => (await press('U9', '', ref)) === null,
    },

    // Outbound
    seen(ref) { const m = find(ref); return m ? { text: unesc(m.text), buttons: buttonsOf(m), edits: m.edits.length } : null; },
    inConversation: (ref, incoming) => { const m = find(ref); return m?.channel === incoming.channelId && m.thread === incoming.threadId; },
    topLevel: (ref) => find(ref)?.thread === null,
    /** Where a text went: 'room', 'dm:<user>' or 'only:<user>' (seen by that person alone, in the room). */
    audiences: (text) => fake.messages.filter((m) => unesc(m.text).includes(text)).map((m) => (m.only ? `only:${m.only}` : /^D/.test(m.channel) ? `dm:${m.channel.slice(1)}` : 'room')),
    reactionsOn: (at) => fake.reactions.filter((r) => r.channel === at.channelId && r.ts === at.messageId).map((r) => r.name),
    count: () => fake.messages.length,
    slowDown: (times) => fake.slowDown(times),
    ghost: (room) => ({ channelId: room.channelId, messageId: '1.999999' }),
    /** Text with something that would ping people, and whether any message pinged. */
    pinging: { text: 'hi <!channel> <!here> <@U0000>', pinged: () => fake.messages.some((m) => /<!(channel|here)>/.test(m.text)) },
    shown: (request, user) => fake.messages.filter((m) => m.channel === `D${user}`).map((m) => unesc(m.text)),
    allow: (user) => fake.admit(user),
    showStatus: () => { fake.statusShown = true; },
  };
}
