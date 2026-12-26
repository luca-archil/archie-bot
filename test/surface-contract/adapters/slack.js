// How the contract suite drives the Slack surface: its real adapter, its own fake. See ../README.md for the shape.
import { createSlack } from '../../../packages/slack/src/index.js';
import { createFakeSlack } from '../../../packages/slack/src/fake-slack.js';

const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); // what Slack does to the text of events
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const buttonsOf = (m) => (m.blocks ?? []).filter((b) => b.type === 'actions').flatMap((b) => b.elements.map((e) => ({ action: e.action_id, label: e.text.text })));

/** minimal: what an adapter must give at least (no rooms' mentions, threads, signed web requests, ...): `can` is empty. */
export async function make({ minimal = false } = {}) {
  const fake = createFakeSlack();
  const hooks = []; // what was posted to a command's response_url: { url, body }
  let broken = 0;
  const fetch = async (url, init) => {
    if (broken > 0) { broken--; return new Response('{}', { status: 500 }); } // a failure whose outcome is unclear
    if (String(url).startsWith('https://hooks.slack.com/')) { hooks.push({ url: String(url), body: JSON.parse(init.body) }); return new Response('ok'); }
    return fake.fetch(url, init);
  };
  const surface = createSlack({ ...fake, fetch });
  const urls = new WeakMap(); // request -> its response_url
  const requests = new WeakMap(); // press incoming -> the request it came in
  const get = (r) => surface.receive({ headers: r.headers, raw: Buffer.from(r.body) });
  const find = (ref) => fake.messages.find((m) => m.channel === ref.channelId && m.ts === ref.messageId);
  let n = 0;
  const press = async (user, action, ref) => { const m = find(ref); const url = `https://hooks.slack.com/actions/T1/${++n}/secret`;
    const request = fake.press(user, action, { channel: m.channel, ts: m.ts, thread: m.thread }, { response_url: url }); const incoming = await get(request); if (incoming) { requests.set(incoming, request); urls.set(request, url); } return incoming; };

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
      const signed = Number(good.headers['x-slack-request-timestamp']); // the one it was signed with, not a new reading of the clock
      const now = signed;
      return {
        'another body': { ...good, body: body.replace('"c"', '"d"') },
        'another time': { ...good, headers: { ...good.headers, 'x-slack-request-timestamp': String(signed - 1) } },
        'another secret': createFakeSlack().sign(body, 'application/json'),
        old: fake.sign(body, 'application/json', now - 301 - 60), early: fake.sign(body, 'application/json', now + 301 + 60),
        'no signature': { ...good, headers: { 'x-slack-request-timestamp': String(now) } },
        'no time': { ...good, headers: { 'x-slack-signature': good.headers['x-slack-signature'] } },
        'half a signature': { ...good, headers: { ...good.headers, 'x-slack-signature': 'v0=ab' } },
        'not JSON': fake.sign('{', 'application/json'),
      };
    },
    receive: get,
    formShown: () => { const view = fake.views.at(-1); return { view, linked: view.blocks.at(-1).elements?.[0].url, values: Object.fromEntries(view.blocks.filter((b) => b.type === 'input').map((b) => [b.block_id, b.element.options ? (b.element.initial_options ?? [b.element.initial_option ?? {}]).map((o) => o.value).join(' ') : b.element.initial_value ?? ''])) }; },
    submit: (user, shown, values) => fake.submit(user, shown.view, values),
    submitElsewhere: (user, shown) => fake.submit(user, shown.view, {}, { api_app_id: 'A9' }),
    /** A message in a thread that already exists, in a room. */
    hearInThread: minimal ? undefined : async ({ user, text }) => {
      const root = fake.mention(user, 'start');
      const ts = JSON.parse(root.body).event.ts; // the raw thread it starts
      await get(root);
      return { incoming: await get(fake.mention(user, text, { thread_ts: ts })), expected: { channelId: 'C1', threadId: ts } };
    },
    handshake: { request: () => fake.sign(JSON.stringify({ type: 'url_verification', challenge: 'c-1' }), 'application/json'), check: (r) => r.challenge === 'c-1' },
    /** what: dm | mention | command. Returns the incoming, the request, and a way to deliver the same event again. */
    async hear(what, { user, text, plain }) {
      if (minimal && what === 'mention') throw new Error('this adapter has no rooms to mention in');
      const url = `https://hooks.slack.com/commands/T1/${++n}/secret`;
      const command = () => fake.sign(new URLSearchParams({ api_app_id: fake.appId, team_id: fake.teamId, command: '/archie', user_id: user, channel_id: 'C1', text, trigger_id: fake.trigger(), ...(plain ? {} : { response_url: url }) }).toString(), 'application/x-www-form-urlencoded');
      fake.admit(user);
      const request = { dm: () => fake.dmFrom(user, esc(text)), mention: () => fake.mention(user, esc(text)), command }[what]();
      urls.set(request, url);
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
    can: minimal ? {} : { twoStepDm: true, mention: true, handshake: true, forged: true, retry: true, refusesEmptyCards: true, working: true, pinging: true, plainCommand: true, maxActionId: true },
    pressAgain: (m) => get(requests.get(m)),
    opens: () => fake.calls.filter(([m]) => m === 'conversations.open').length,
    mark: () => ({ messages: fake.messages.length, hooks: hooks.length, edits: fake.messages.reduce((a, m) => a + m.edits.length, 0) }),
    /** What was said since the mark went to that person alone: a message for them, or a private callback that keeps the card. */
    toldPrivately(mark, user, press) {
      const now = fake.messages.slice(mark.messages);
      const url = press ? urls.get(requests.get(press)) : null;
      const calls = hooks.slice(mark.hooks).filter((x) => x.url === url);
      const edits = fake.messages.reduce((a, m) => a + m.edits.length, 0);
      return edits === mark.edits && now.every((m) => m.only === user || m.channel === `D${user}`) &&
        calls.every((x) => x.body.response_type === 'ephemeral' && x.body.replace_original === false) && (calls.length > 0 || now.length > 0);
    },
    quietSince: (mark) => fake.messages.length === mark.messages && hooks.length === mark.hooks,
    count: () => fake.messages.length,
    slowDown: (times) => fake.slowDown(times),
    ghost: (room) => ({ channelId: room.channelId, messageId: '1.999999' }),
    /** Text with something that would ping people, and whether any message pinged. */
    pinging: { text: 'hi <!channel> <!here> <@U0000>', pinged: () => fake.messages.some((m) => /<!(channel|here)>/.test(m.text)) },
    /** What reached the person who ran the command by the deferred route, and whether it was made for them alone. */
    shown: (request) => hooks.filter((x) => x.url === urls.get(request)).map((x) => unesc(x.body.text ?? '')),
    shownPrivately: (request) => hooks.filter((x) => x.url === urls.get(request)).every((x) => x.body.response_type === 'ephemeral'),
    ephemeral: (body) => body.response_type === 'ephemeral' || Object.keys(body).length === 0, // an empty body shows nothing
    sends: () => fake.calls.filter(([m]) => m === 'chat.postMessage' || m === 'chat.postEphemeral').length,
    breakNext(times = 1) { broken = times; },
    statusTrace: () => fake.statuses.map((x) => x.status),
    stoppedWorking: () => fake.statuses.at(-1)?.status === '',
    allow: (user) => fake.admit(user),
    showStatus: () => { fake.statusShown = true; },
  };
}
