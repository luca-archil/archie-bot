// A fake Discord for tests and local tries: signs what it "sends" like the real one, keeps what is posted, and has a
// live connection that can be dropped. Its rules come from Discord's docs. It hasn't been compared with a real server.
import { generateKeyPairSync, randomBytes, sign as signWith } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';

const SERVER_MESSAGES = 1 << 9;
const DIRECT_MESSAGES = 1 << 12;

/** Call start() for the live connection, and stop() after it. */
export function createFakeDiscord({ appId = '100', self = '200', botToken = randomBytes(12).toString('hex'), beatMs = 60_000 } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const messages = []; // { channel, id, text, flags, pings, buttons, edits, answers? }
  const calls = [];
  const channels = new Map([['300', { id: '300', type: 0, guild_id: '400' }]]);
  const commands = new Map();
  const sessions = new Map(); // id -> { seq, sent: [event], ws }
  const seen = []; // what was said on the live connection: [op, d]
  let n = Date.now() * 1000; // ids are never used twice, also not by another fake
  let busy = 0;
  let server;
  let silent = false;
  let held = 0;
  const answers = new Map(); // a command's token -> what its person sees
  const waits = new Map(); // a press sent over the live connection -> its token, until it is answered
  const sent = new Map(); // messages with files, to be looked up again
  const next = () => String(++n);
  const dmOf = (user) => { const id = `77${user}`; channels.set(id, { id, type: 1 }); return id; };

  const sign = (body, at = Math.floor(Date.now() / 1000), key = privateKey) => ({ method: 'POST', body, headers: {
    'content-type': 'application/json', 'x-signature-timestamp': String(at), 'x-signature-ed25519': signWith(null, Buffer.from(`${at}${body}`), key).toString('hex') } });
  const interaction = (user, more) => sign(JSON.stringify({ application_id: appId, id: next(), token: randomBytes(8).toString('hex'), version: 1, guild_id: '400', channel_id: '300', member: { user: { id: user } }, ...more }));

  const WORDS = 1 << 15;
  const mayHaveWords = () => !!(fake.flags & ((1 << 18) | (1 << 19)));
  /** d: what to send, or a function that gives it for a connection with these intents. */
  function dispatch(t, d, only) {
    for (const s of sessions.values()) {
      if (only && !(s.intents & only)) continue;
      const event = { op: 0, t, s: ++s.seq, d: typeof d === 'function' ? d(s.intents) : d };
      s.sent.push(event);
      if (s.ws?.readyState === 1 && !silent) s.ws.send(JSON.stringify(event));
    }
  }
  function say(m) {
    const bare = m.guild_id && !m.mentions.some((u) => u.id === self) && m.author.id !== self; // its words need an approval, and a connection that asks for them
    dispatch('MESSAGE_CREATE', (intents) => (bare && !(intents & WORDS && mayHaveWords()) ? { ...m, content: '', attachments: [] } : m), m.guild_id ? SERVER_MESSAGES : DIRECT_MESSAGES);
    if (m.attachments?.length) sent.set(m.id, m);
    return m;
  }

  const fake = {
    appId, self, botToken, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
    reactions: [], profiles: [], isPublic: false, flags: 0, history: new Map(), // history: channel -> its messages as Discord has them, oldest first
    guilds: new Map(), // id -> { id, name, owner_id, roles: [{ id, permissions }], members: { user: [role] } }, for listing channels; the channels are in `channels`
    nameLimit: false, messages, calls, channels, commands, sessions, seen, sign, dmOf,
    /** What only that person sees after a command or press: `request` as command() or press() made it. */
    answerTo: (request) => answers.get(JSON.parse(request.body).token)?.content ?? null,
    buttonsOf: (request) => answers.get(JSON.parse(request.body).token)?.components ?? null, // and the rows of buttons under it
    /** What is in each file: address -> bytes. */
    files: new Map(),
    /** A file as a message carries it. */
    file(filename, bytes, content_type = 'image/png', more) {
      const id = next();
      const a = { id, filename, content_type, size: bytes.length, url: `https://cdn.discordapp.com/attachments/300/${id}/x?ex=1&hm=2`, ...more };
      fake.files.set(a.url, bytes);
      return a;
    },
    /** Every download: { url, authorization }. */
    downloads: [],
    texts: (channel) => messages.filter((m) => m.channel === channel).map((m) => m.text),
    slowDown(times) { busy = times; },

    ping: () => sign(JSON.stringify({ application_id: appId, id: next(), type: 1 })),
    command: (user, text, more) => interaction(user, { type: 2, data: { type: 1, name: 'archie', options: text ? [{ name: 'text', type: 3, value: text }] : [] }, ...more }),
    /** card: a message in `messages`. */
    press(user, action, card, more) {
      const request = interaction(user, { type: 3, data: { component_type: 2, custom_id: action }, message: { id: card.id, channel_id: card.channel }, ...more });
      const { id, token } = JSON.parse(request.body);
      waits.set(id, token); // it can be answered by a request of its own too
      return request;
    },

    /** Sends a form (the data a command was answered with) with these words in it; a field that isn't given is sent as it was. */
    /** The same for an app with no address of its own: Discord sends it over the live connection, whatever it asked to hear. Gives what answerTo() and buttonsOf() take. */
    pressLive(user, action, card, more) {
      const request = interaction(user, { type: 3, data: { component_type: 2, custom_id: action }, message: { id: card.id, channel_id: card.channel }, ...more });
      const event = JSON.parse(request.body);
      waits.set(event.id, event.token);
      dispatch('INTERACTION_CREATE', event);
      return request;
    },
    /** Discord's three seconds for that press are over. */
    tooLate: (request) => { waits.delete(JSON.parse(request.body).id); },
    submit: (user, form, values = {}, more) => interaction(user, { type: 5, data: { custom_id: form.custom_id, components: form.components.map((c) => (c.type !== 18 ? { type: c.type } : { type: 18, component: c.component.type === 3
      ? { type: 3, custom_id: c.component.custom_id, values: values[c.component.custom_id]?.split(' ').filter(Boolean) ?? c.component.options.filter((o) => o.default).map((o) => o.value) }
      : { type: 4, custom_id: c.component.custom_id, value: values[c.component.custom_id] ?? c.component.value ?? '' } })) }, ...more }),

    /** People's messages, over the live connection. */
    dmFrom: (user, text, more) => say({ id: next(), type: 0, channel_id: dmOf(user), author: { id: user }, content: text, mentions: [], ...more }),
    chat: (user, text, more) => say({ id: next(), type: 0, channel_id: '300', guild_id: '400', author: { id: user }, content: text, mentions: [], ...more }),
    mention: (user, text, more) => fake.chat(user, `<@${self}> ${text}`, { mentions: [{ id: self }], ...more }),
    again: (m) => say(m),
    /** Somebody deletes it. */
    remove: (m) => { sent.delete(m.id); },

    async start() {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      server.on('connection', (ws) => {
        const tell = (x) => { if (!silent) ws.send(JSON.stringify(x)); };
        tell({ op: 10, d: { heartbeat_interval: beatMs } });
        // Like Discord: a normal goodbye from the bot ends its session.
        ws.on('close', (code) => { if (code === 1000 || code === 1001) for (const [id, s] of sessions) if (s.ws === ws) sessions.delete(id); });
        ws.on('message', (raw) => {
          const { op, d } = JSON.parse(raw);
          seen.push([op, d]);
          if (op === 1) return tell({ op: 11 });
          if (d.token !== botToken) return ws.close(4004);
          if (held > 0) { held--; return; }
          if (op === 2 && d.intents & WORDS && !mayHaveWords()) return ws.close(4014);
          if (op === 2) {
            const s = { seq: 1, sent: [], ws, intents: d.intents };
            const id = randomBytes(8).toString('hex');
            sessions.set(id, s); // beside any other: each hears everything
            return tell({ op: 0, t: 'READY', s: 1, d: { session_id: id, resume_gateway_url: fake.url, user: { id: self } } });
          }
          const s = sessions.get(d.session_id);
          if (!s) return tell({ op: 9, d: false });
          s.ws = ws;
          for (const e of s.sent.filter((x) => x.s > d.seq)) tell(e);
          tell({ op: 0, t: 'RESUMED', s: ++s.seq, d: {} });
        });
      });
      fake.url = `ws://127.0.0.1:${server.address().port}`;
      return fake;
    },
    /** The line is cut, without a goodbye. */
    cut() { for (const ws of server.clients) ws.terminate(); },
    close(code) { for (const ws of server.clients) ws.close(code); },
    tell(x) { for (const ws of server.clients) ws.send(JSON.stringify(x)); },
    /** The connection looks open but nothing comes through any more. */
    silence(on = true) { silent = on; },
    /** The next `times` greetings get no answer, though heartbeats do. */
    hold(times) { held = times; },
    /** Every "is typing" sent: { channel, at }. */
    typing: [],
    connected: () => [...sessions.values()].some((s) => s.ws?.readyState === 1),
    forget() { sessions.clear(); },
    async stop() { fake.cut(); server.close(); await once(server, 'close'); },

    async fetch(url, init) {
      if (!url.startsWith('https://discord.com/')) {
        fake.downloads.push({ url, authorization: init.headers?.authorization ?? null });
        return fake.files.has(url) ? new Response(fake.files.get(url)) : new Response('gone', { status: 404 });
      }
      const path = url.replace('https://discord.com/api/v10', '');
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push([init.method, path, body]);
      const answer = (x, status = 200) => new Response(JSON.stringify(x), { status });
      const no = (code, status = 400) => answer({ code, message: 'no' }, status);
      if (init.headers.authorization !== `Bot ${botToken}`) return no(0, 401);
      if (busy > 0) { busy--; return answer({ retry_after: 0, global: false }, 429); }
      if (path === '/users/@me' && init.method === 'GET') return answer({ id: self, username: 'fake-bot', bot: true, avatar: fake.avatar ?? null });
      if (path === '/applications/@me') return answer({ id: appId, name: 'Fake app', bot_public: fake.isPublic, flags: fake.flags });
      if (path === '/users/@me' && init.method === 'PATCH') {
        if (body.username && fake.nameLimit) return answer({ retry_after: 3600, global: false }, 429);
        fake.profiles.push({ username: body.username, avatar: body.avatar });
        return answer({ id: self });
      }
      if (path === '/gateway/bot') return answer({ url: fake.url, shards: 1 });
      if (path === '/users/@me/channels') return answer({ id: dmOf(body.recipient_id), type: 1 });
      if (path === `/applications/${appId}/commands`) { commands.set(body.name, body); return answer({ id: '1', ...body }); }
      const past = /^\/channels\/(\d+)\/messages\?(?:before=(\d+)&)?limit=(\d+)$/.exec(path);
      if (past && init.method === 'GET') {
        if (!channels.has(past[1])) return no(10003, 404);
        const reads = fake.flags & ((1 << 18) | (1 << 19));
        const seenBy = (m) => (reads || m.author.id === self || m.mentions?.some((u) => u.id === self) ? m : { ...m, content: '', attachments: [] });
        return answer((fake.history.get(past[1]) ?? []).filter((m) => !past[2] || BigInt(m.id) < BigInt(past[2])).slice(-Number(past[3])).reverse().map(seenBy));
      }
      const top = /^\/channels\/(\d+)\/messages\?after=0&limit=1$/.exec(path); // the oldest one
      if (top && init.method === 'GET') return channels.has(top[1]) ? answer((fake.history.get(top[1]) ?? []).slice(0, 1)) : no(10003, 404);
      const one = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path);
      if (one && init.method === 'GET') {
        const m = sent.get(one[2]) ?? (fake.history.get(one[1]) ?? []).find((x) => x.id === one[2]);
        return m && (m.channel_id ?? one[1]) === one[1] ? answer(m) : no(10008, 404);
      }
      if (path.startsWith('/users/@me/guilds?')) return answer([...fake.guilds.values()].filter((g) => g.members[self]).map(({ id, name }) => ({ id, name })));
      const [, guild, sub, who] = /^\/guilds\/(\d+)(?:\/(channels|members|emojis)(?:\/(\d+))?)?$/.exec(path) ?? [];
      if (guild) {
        const g = fake.guilds.get(guild);
        if (!g?.members[self]) return no(10004, 404);
        if (sub === 'channels') return answer([...channels.values()].filter((c) => c.guild_id === guild));
        if (sub === 'emojis') return answer(g.emojis ?? []);
        if (sub === 'members') return g.members[who] ? answer({ user: { id: who }, roles: g.members[who] }) : no(10007, 404);
        return answer({ id: g.id, name: g.name, owner_id: g.owner_id, roles: g.roles });
      }
      const typing = /^\/channels\/(\d+)\/typing$/.exec(path);
      if (typing) { if (!channels.has(typing[1])) return no(10003, 404); fake.typing.push({ channel: typing[1], at: Date.now() }); return new Response(null, { status: 204 }); }
      const back = /^\/interactions\/(\d+)\/(\w+)\/callback$/.exec(path);
      if (back) {
        if (waits.get(back[1]) !== back[2]) return no(10062, 404); // unknown, or answered already
        if (![4, 6, 7].includes(body.type) || body.data?.content?.length > 2000 || (body.data?.components?.[0]?.components ?? []).some((b) => !b.custom_id || b.custom_id.length > 100)) return no(50035);
        waits.delete(back[1]);
        answers.set(back[2], { ...body.data, type: body.type });
        return new Response(null, { status: 204 });
      }
      const hook = /^\/webhooks\/(\d+)\/(\w+)(\/messages\/@original)?$/.exec(path);
      if (hook) { if (body.content.length > 2000) return no(50035); answers.set(hook[2], body); return answer({ id: '1' }); }
      const react = /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(path);
      if (react) {
        if (!channels.has(react[1])) return no(10003, 404);
        const [, called] = /^\w+:(\d+)$/.exec(decodeURIComponent(react[3])) ?? [];
        if (called && ![...fake.guilds.values()].some((g) => g.members[self] && g.emojis?.some((e) => e.id === called))) return no(10014, 404);
        fake.reactions.push({ channel: react[1], message: react[2], emoji: decodeURIComponent(react[3]) });
        return new Response(null, { status: 204 });
      }
      const [, inside, person] = /^\/channels\/(\d+)\/thread-members\/(\d+)$/.exec(path) ?? [];
      if (inside) return channels.get(inside)?.people?.includes(person) ? answer({ id: inside, user_id: person }) : no(10007, 404);
      const [, channel, what, message, threads] = /^\/channels\/(\d+)(?:\/(messages)(?:\/(\d+)(\/threads)?)?)?$/.exec(path) ?? [];
      const c = channels.get(channel);
      if (!c) return no(10003, 404);
      if (!what) return answer(c);
      if (threads) {
        if (c.noThreads) return no(50013, 403);
        if (channels.has(message)) return no(160004);
        const thread = { id: message, type: 11, parent_id: channel };
        channels.set(message, thread);
        return answer(thread, 201);
      }
      if (body.content?.length > 2000 || (body.components?.[0]?.components ?? []).some((b) => !b.custom_id || b.custom_id.length > 100)) return no(50035);
      if (!body.content) return no(50006);
      if (body.message_reference && fake.noHistory) return no(160002);
      if (fake.gone === body.message_reference?.message_id && fake.gone && body.message_reference.fail_if_not_exists !== false) return no(50035);
      const shown = { text: body.content, flags: body.flags ?? 0, pings: body.allowed_mentions ?? 'all' };
      if (init.method === 'PATCH') {
        const m = messages.find((x) => x.channel === channel && x.id === message);
        if (!m) return no(10008, 404);
        m.edits.push(body.content);
        Object.assign(m, shown, body.components ? { buttons: body.components.flatMap((r) => r.components) } : {});
        return answer({ id: m.id });
      }
      const m = { channel, id: next(), ...shown, buttons: (body.components ?? []).flatMap((r) => r.components), edits: [], ...(body.message_reference ? { answers: body.message_reference.message_id } : {}) };
      messages.push(m);
      say({ id: m.id, type: 0, channel_id: channel, ...(c.type === 1 ? {} : { guild_id: '400' }), author: { id: self, bot: true }, content: m.text, mentions: [] });
      return answer({ id: m.id });
    },
  };
  return fake;
}
