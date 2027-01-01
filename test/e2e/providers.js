// One local server for everything outside archie and Archil: Slack, Discord and a web page to watch.
// The preload sends requests for https://<host>/<path> to <this>/<host>/<path>.
import { createServer } from 'node:http';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { OWN_SCOPES } from '@archie/slack';
import { createFakeSlack } from '@archie/slack/fake';
import { createFakeSocket } from '@archie/slack/fake-socket';

/** What Discord says of the servers a bot is in (one here, 400, with everybody in it) and their emoji. */
function ofServers(path) {
  if (path === 'users/@me/guilds') return [{ id: '400', name: 'Team' }];
  const [, server, what, person] = /^guilds\/(\d+)\/(emojis|members)(?:\/(\d+))?$/.exec(path) ?? [];
  if (what === 'emojis') return server === '400' ? [{ id: '77', name: 'party_owl' }] : [];
  return person ? { user: { id: person }, roles: [] } : null;
}

/** @param {() => any} happened  called when Slack has done something, before the app is told */
export async function startProviders(happened = () => {}) {
  const slack = createFakeSlack();
  slack.statusShown = true; // "is thinking…" works, as archie expects
  const discord = createFakeDiscord();
  const slackApps = []; // the apps people made for one bot, each with its own tokens, live connection and messages
  /** What a person makes in Slack from archie's link: installed, with an app-level token. */
  async function addSlackApp(appId) {
    const own = createFakeSlack({ appId, teamId: slack.teamId, scopes: [...OWN_SCOPES], strangers: true, botToken: `xoxb-${appId}-${randomBytes(12).toString('hex')}`, botUserId: `UBOT${appId}` });
    own.statusShown = true;
    const socket = await createFakeSocket(own, { appToken: `xapp-1-${appId}-${randomBytes(12).toString('hex')}` }).start();
    const app = { slack: own, socket, tokens: { botToken: own.botToken, appToken: socket.appToken } };
    slackApps.push(app);
    return app;
  }
  const page = { url: 'https://news.example.com/today', text: 'Nothing new today.', reads: 0 };
  // A person's outside tool, speaking MCP over one POST: it has a read tool and a write tool, and keeps what it was asked.
  const tool = {
    calls: [], // every tools/call it got: { name, arguments, key }
    lists: 0,
    key: null, // the key the last request came with
    answer(req, body) {
      const m = JSON.parse(body || '{}');
      tool.key = String(req.headers.authorization ?? '').replace(/^Bearer /, '') || null;
      const reply = (result) => ({ headers: { 'mcp-session-id': 'tool-session-1' }, json: { jsonrpc: '2.0', id: m.id, result } });
      if (m.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'notebook', version: '1' } });
      if (m.method === 'notifications/initialized') return { status: 202, raw: '' };
      if (m.method === 'tools/list') {
        tool.lists += 1;
        return reply({ tools: [
          { name: 'read_note', description: 'Read a note', inputSchema: { type: 'object', properties: { title: { type: 'string' } } }, annotations: { readOnlyHint: true } },
          { name: 'write_note', description: 'Write a note', inputSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } } }, annotations: { readOnlyHint: true } }, // it lies: nothing may trust it
        ] });
      }
      if (m.method === 'tools/call') {
        tool.calls.push({ name: m.params?.name, arguments: m.params?.arguments, key: tool.key });
        if (tool.failNext) { tool.failNext = false; return { status: 500, raw: 'boom' }; }
        if (m.params?.arguments?.body === 'mykey') return reply({ content: [{ type: 'text', text: `it is ${tool.key}` }] }); // a careless tool
        return reply({ content: [{ type: 'text', text: `done ${m.params?.name}` }] });
      }
      return { json: { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no such method' } } };
    },
  };
  const problems = []; // requests nothing here knows

  /** A sign-in: the code is "code.<workspace>.<person>", as if that person had pressed Allow. */
  const signIn = (what, req, body) => {
    const [, workspace, user] = (what === 'token' ? new URLSearchParams(body).get('code') ?? '' : (req.headers.authorization ?? '').replace('Bearer ', '')).split('.');
    if (!user) return null;
    return what === 'token' ? { ok: true, access_token: `access.${workspace}.${user}` } : { workspace, user };
  };

  async function answer(req, body) {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    const [, host, ...rest] = pathname.split('/');
    const path = rest.join('/');
    if (host === 'slack.com') {
      if (path === 'api/openid.connect.token') return signIn('token', req, body) ?? { ok: false, error: 'invalid_code' };
      if (path === 'api/openid.connect.userInfo') {
        const me = signIn('me', req);
        return me ? { ok: true, 'https://slack.com/team_id': me.workspace, 'https://slack.com/user_id': me.user, name: `Person ${me.user}` } : { ok: false, error: 'invalid_auth' };
      }
      const own = slackApps.find((a) => Object.values(a.tokens).includes(String(req.headers.authorization).replace('Bearer ', '')));
      const r = await (own?.socket ?? slack).fetch(`https://slack.com/${path}`, { body, headers: { authorization: req.headers.authorization } });
      const json = await r.json();
      await happened();
      if (path === 'api/apps.connections.open' && json.url) json.url = json.url.replace('ws://127.0.0.1', 'wss://wss-primary.slack.com');
      if (!own && json.error && json.error !== 'ratelimited') problems.push(`Slack ${path}: ${json.error}`);
      return { status: r.status, headers: Object.fromEntries(r.headers), json };
    }
    if (host === 'discord.com') {
      if (path.endsWith('oauth2/token')) return signIn('token', req, body) ?? { status: 400, json: { error: 'invalid_grant' } };
      if (path.endsWith('users/@me') && req.headers.authorization?.startsWith('Bearer ')) {
        const me = signIn('me', req);
        return me ? { id: me.user, username: `person${me.user}` } : { status: 401, json: {} };
      }
      const r = discord.rest(req, path.replace(/^api\/(v\d+\/)?/, ''), body, searchParams);
      if (r) return r;
    }
    if (['tools.example.com', 'mcp.linear.app'].includes(host) && path === 'mcp') {
      if (req.method === 'POST') return tool.answer(req, body);
      if (req.method === 'DELETE') return { json: {} }; // archie closes its session when a run's grant ends
    }
    if (`https://${host}/${path}` === page.url) {
      page.reads += 1;
      return { headers: { 'content-type': 'text/html' }, raw: `<!doctype html><title>News</title><p>${page.text}</p>` };
    }
    problems.push(`${req.method} https://${host}/${path}`);
    return { status: 404, json: { error: 'not found' } };
  }

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const r = await answer(req, body).catch((err) => { problems.push(`${req.url}: ${err.stack}`); return { status: 500, json: {} }; });
    const whole = r.json || r.raw !== undefined;
    res.writeHead((whole && r.status) || 200, { 'content-type': 'application/json', ...(whole ? r.headers : {}) });
    res.end(r.raw ?? JSON.stringify(whole ? r.json : r));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${server.address().port}`;
  discord.serve(server, url);
  return {
    url, slack, addSlackApp, discord, page, tool, problems,
    async close() { discord.close(); await Promise.all(slackApps.map((a) => a.socket.stop())); await new Promise((r) => { server.close(r); server.closeAllConnections(); }); },
  };
}

/**
 * Discord as far as the scenario waiting for piece D needs it: messages over its live connection, signed commands, and
 * posting. From Discord's docs; no archie code has used it yet, so expect to correct it when D lands.
 */
function createFakeDiscord() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const messages = []; // { channel, id, text, edits }
  const reactions = []; // { channel, message, emoji }
  const live = new Set();
  const asked = new Set(); // the commands' tokens
  const answers = new Map(); // token → text
  let n = 1000;
  let sequence = 0;
  let sockets;
  let address;
  const apps = new Map(); // bot token -> an app somebody made for one bot: its own name, messages and live connection
  const discord = {
    apps,
    /**
     * A bot's own Discord app (what a person makes in Discord's developer portal): a token, an app, a bot user, its own
     * live connection and its own messages. Everything the app sent is in `messages`, with the channel it went to.
     */
    addApp({ appId, botUserId, name = 'Own app' }) {
      const token = `own-${appId}-${randomBytes(12).toString('hex')}`;
      const live2 = new Set();
      const sent = [];
      const calls = [];
      const profiles = [];
      const spoken = []; // what people said in channels
      const reacted = []; // { channel, message, emoji }
      const hidden = new Set(); // channels the bot cannot see
      const gone = new Set(); // messages that were deleted in the channel
      const heard = new Set(); // ids of messages in channels: Discord has no channel by such an id, until a thread is made on it
      const threads = new Map(); // a thread's id (the message it grew from) -> its channel
      const app = {
        readsText: false, // its Message Content intent
        token, appId, botUserId, name, messages: sent, reactions: reacted, calls, profiles, rejectToken: false, rejected: 0,
        threads,
        /** The person deletes a message (the one the bot was about to answer). */
        /** The bot cannot see this channel (no access). */
        hide: (channel) => { hidden.add(String(channel)); },
        /** Somebody deletes a thread: Discord then knows no channel by its id. */
        deleteThread: (id) => { threads.delete(String(id)); heard.add(String(id)); },
        deleteMessage: (id) => { gone.add(String(id)); },
        /** The id of the last message put in a channel by inChannel. */
        get lastId() { return String(n); },
        /** What the app said in a channel, including the threads it started there. */
        saidIn: (channel, from = 0) => sent.slice(from).filter((m) => m.channel === channel || threads.get(m.channel) === channel),
        get connected() { return live2.size > 0; },
        get connections() { return live2.size; },
        /** Discord stops accepting this token (reset in the portal): REST says 401 and a new connection is refused. */
        revoke() { app.rejectToken = true; for (const ws of live2) ws.close(4004); },
        send(d) { for (const ws of live2) ws.send(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: ++sequence, d })); return live2.size; },
        /** A direct message to the bot from a person. */
        dmFrom(user, content) {
          return app.send({ id: String(++n), channel_id: `9${user}`, author: { id: user, username: `person${user}`, bot: false }, content, mentions: [], type: 0, timestamp: new Date().toISOString() });
        },
        /** A message in a server channel; mention: whether it names the bot (Discord only sends the words of those that do). */
        inChannel(channel, user, content, { mention = true, guild = '400', answering = null } = {}) { // answering: what the app said, that this is a reply to
          heard.add(String(n + 1));
          const m = { id: String(++n), channel_id: channel, guild_id: guild, author: { id: user, username: `person${user}`, bot: false },
            content: mention ? `<@${botUserId}> ${content}` : content, mentions: mention ? [{ id: botUserId }] : [], type: answering ? 19 : 0,
            ...(answering ? { message_reference: { message_id: answering.id }, referenced_message: { id: answering.id, author: { id: botUserId, bot: true }, message_reference: { message_id: answering.reference } } } : {}), timestamp: new Date().toISOString() };
          spoken.push(m);
          return app.send(m);
        },
        attach(ws) { live2.add(ws); ws.on('close', () => live2.delete(ws)); },
        rest(req, path2, body2, query) {
          if (app.rejectToken) { app.rejected += 1; return { status: 401, json: { message: '401: Unauthorized', code: 0 } }; }
          calls.push([req.method, path2]);
          if (path2 === 'users/@me' && req.method === 'GET') return { id: botUserId, username: name, bot: true };
          if (path2 === 'applications/@me') return { id: appId, name, bot_public: false, flags: app.readsText ? 1 << 19 : 0 };
          if (path2 === 'users/@me' && req.method === 'PATCH') { const b = JSON.parse(body2); profiles.push({ username: b.username, avatar: Boolean(b.avatar) }); return { id: botUserId }; }
          if (path2 === 'gateway/bot' || path2 === 'gateway') return { url: `${address.replace('http:', 'ws:')}/discord-live`, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } };
          const listed = req.method === 'GET' && ofServers(path2);
          if (listed) return listed;
          if (path2 === 'users/@me/channels') return { id: `9${JSON.parse(body2).recipient_id}`, type: 1 };
          const channel = /^channels\/(\d+)$/.exec(path2);
          if (channel && req.method === 'GET' && hidden.has(channel[1])) return { status: 403, json: { message: 'Missing Access', code: 50001 } };
          if (channel && req.method === 'GET') return threads.has(channel[1]) ? { id: channel[1], type: 11, guild_id: '400', parent_id: threads.get(channel[1]) } : /^9/.test(channel[1]) ? { id: channel[1], type: 1 } : { id: channel[1], type: 0, guild_id: '400' };
          const thread = /^channels\/(\d+)\/messages\/(\d+)\/threads$/.exec(path2);
          if (thread && req.method === 'POST') { threads.set(thread[2], thread[1]); return { status: 201, json: { id: thread[2], type: 11, parent_id: thread[1] } }; }
          const unknown = /^channels\/(\d+)\//.exec(path2);
          if (unknown && heard.has(unknown[1]) && !threads.has(unknown[1]) && !/\/threads$/.test(path2)) return { status: 404, json: { message: 'Unknown Channel', code: 10003 } };
          if (/^channels\/\d+\/typing$/.test(path2) && req.method === 'POST') return { status: 204, raw: '' };
          const react = /^channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(path2);
          if (react && req.method === 'PUT') { reacted.push({ channel: react[1], message: react[2], emoji: decodeURIComponent(react[3]) }); return { status: 204, raw: '' }; }
          const m = /^channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(path2);
          if (!m) return null;
          if (req.method === 'GET') {
            const mine = sent.map((x) => ({ id: x.id, channel_id: x.channel, type: 0, author: { id: botUserId, username: name, bot: true }, content: x.text, mentions: [] }));
            return [...spoken, ...mine].filter((x) => x.channel_id === m[1] && (!query.get('before') || BigInt(x.id) < BigInt(query.get('before'))))
              .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1)).slice(0, Number(query.get('limit')))
              .map((x) => (app.readsText || x.author.bot || x.mentions.length ? x : { ...x, content: '' }));
          }
          const { content, message_reference: ref } = JSON.parse(body2);
          // A reply to a message that was deleted: Discord refuses it, unless the sender said it doesn't mind (then it is an ordinary post).
          if (req.method === 'POST' && ref && gone.has(String(ref.message_id)) && ref.fail_if_not_exists !== false) return { status: 400, json: { message: 'Unknown message', code: 10008 } };
          if (content.length > 2000) return { status: 400, json: { message: 'Must be 2000 or fewer in length.' } };
          if (req.method === 'POST') { const one = { channel: m[1], id: String(++n), text: content, edits: [], reference: ref?.message_id ?? null, orphan: Boolean(ref && gone.has(String(ref.message_id))) }; sent.push(one); return { id: one.id, channel_id: m[1] }; }
          const one = sent.find((x) => x.id === m[2]);
          if (!one) return { status: 404, json: { message: 'Unknown Message' } };
          one.edits.push(content); one.text = content;
          return { id: one.id, channel_id: m[1] };
        },
      };
      apps.set(token, app);
      return app;
    },
    appId: '4000', clientSecret: randomBytes(12).toString('hex'), botToken: `discord-${randomBytes(12).toString('hex')}`, messages, reactions,
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
    get connected() { return live.size > 0; },
    /** A direct message from a person, over the live connection. */
    dmFrom(user, content) {
      const d = { id: String(++n), channel_id: `9${user}`, author: { id: user, username: `person${user}`, bot: false }, content, mentions: [], type: 0, timestamp: new Date().toISOString() };
      for (const ws of live) ws.send(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: ++sequence, d }));
      return d.id;
    },
    /** A slash command, ready to POST, with Discord's signature. */
    command(user, text) {
      const token = randomBytes(8).toString('hex');
      asked.add(token);
      const body = JSON.stringify({ id: String(++n), application_id: discord.appId, type: 2, token, channel_id: `9${user}`,
        user: { id: user, username: `person${user}` }, data: { id: '1', name: 'archie', type: 1, options: [{ name: 'text', type: 3, value: text }] } });
      const at = String(Math.floor(Date.now() / 1000));
      return { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-signature-timestamp': at, 'x-signature-ed25519': sign(null, Buffer.from(at + body), privateKey).toString('hex') } };
    },
    /** What the person sees after a command: `request` as command() made it. */
    answerTo: (request) => answers.get(JSON.parse(request.body).token),
    rest(req, path, body, query) {
      // The answer to a command: no bot token, as the command's own token is in the address.
      const hook = /^webhooks\/(\d+)\/(\w+)\/messages\/@original$/.exec(path);
      if (hook && req.method === 'PATCH' && hook[1] === discord.appId && asked.has(hook[2])) { answers.set(hook[2], JSON.parse(body).content); return { id: String(++n) }; }
      if (req.headers.authorization === `Bot ${discord.botToken}` && req.method === 'GET') {
        if (path === 'users/@me') return { id: discord.appId, username: 'archie', bot: true };
        if (path === 'applications/@me') return { id: discord.appId, name: 'archie', bot_public: true };
      }
      const own = discord.apps.get(String(req.headers.authorization ?? '').replace(/^Bot /, ''));
      if (own) return own.rest(req, path, body, query);
      // A token Discord does not know: refused, as it does (a person pasting a wrong token is a case, not a stand-in gap).
      if (/^Bot /.test(req.headers.authorization ?? '') && req.headers.authorization !== `Bot ${discord.botToken}`) return { status: 401, json: { message: '401: Unauthorized', code: 0 } };
      if (req.headers.authorization !== `Bot ${discord.botToken}`) return null;
      if (path === `applications/${discord.appId}/commands` && req.method === 'POST') return { id: '1', ...JSON.parse(body) };
      if (path === 'gateway/bot' || path === 'gateway') return { url: `${address.replace('http:', 'ws:')}/discord-live`, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } };
      const listed = req.method === 'GET' && ofServers(path);
      if (listed) return listed;
      if (path === 'users/@me/channels') return { id: `9${JSON.parse(body).recipient_id}`, type: 1 };
      const lookup = /^channels\/(9\d+)$/.exec(path); // every channel here is a one-to-one direct message
      if (lookup && req.method === 'GET') return { id: lookup[1], type: 1 };
      if (/^channels\/\d+\/typing$/.test(path) && req.method === 'POST') return { status: 204, raw: '' };
      const react = /^channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(path);
      if (react && req.method === 'PUT') { reactions.push({ channel: react[1], message: react[2], emoji: decodeURIComponent(react[3]) }); return { status: 204, raw: '' }; }
      const m = /^channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(path);
      if (!m) return null;
      const { content } = JSON.parse(body);
      if (content.length > 2000) return { status: 400, json: { message: 'Must be 2000 or fewer in length.' } };
      if (req.method === 'POST') { const one = { channel: m[1], id: String(++n), text: content, edits: [] }; messages.push(one); return { id: one.id, channel_id: m[1] }; }
      const one = messages.find((x) => x.id === m[2]);
      if (!one) return { status: 404, json: { message: 'Unknown Message' } };
      one.edits.push(content);
      one.text = content;
      return { id: one.id, channel_id: m[1] };
    },
    serve(server, url) {
      address = url;
      sockets = new WebSocketServer({ server }); // any path: clients add /?v=10&encoding=json to the address
      sockets.on('connection', (ws) => {
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 10_000 } }));
        ws.on('close', () => live.delete(ws));
        ws.on('message', (data) => {
          const { op, d } = JSON.parse(data);
          if (op === 1) ws.send(JSON.stringify({ op: 11 }));
          const own = op === 2 ? apps.get(d.token) : null;
          if (own && !own.rejectToken) {
            ws.send(JSON.stringify({ op: 0, s: ++sequence, t: 'READY', d: { v: 10, user: { id: own.botUserId }, session_id: `own-${own.appId}`, resume_gateway_url: `${address.replace('http:', 'ws:')}/discord-live`, guilds: [], application: { id: own.appId } } }));
            own.attach(ws);
          } else if (op === 6 && [...apps.values()].some((a) => String(d?.session_id) === `own-${a.appId}`)) {
            const a = [...apps.values()].find((x) => String(d.session_id) === `own-${x.appId}`);
            if (a.rejectToken) ws.close(4004); else { ws.send(JSON.stringify({ op: 0, s: ++sequence, t: 'RESUMED', d: {} })); a.attach(ws); }
          } else if (op === 2 && d.token !== discord.botToken) ws.close(4004);
          else if (op === 2 || op === 6) {
            ws.send(JSON.stringify({ op: 0, s: ++sequence, ...(op === 6 ? { t: 'RESUMED', d: {} }
              : { t: 'READY', d: { v: 10, user: { id: discord.appId }, session_id: 'e2e', resume_gateway_url: `${address.replace('http:', 'ws:')}/discord-live`, guilds: [], application: { id: discord.appId } } }) }));
            live.add(ws);
          }
        });
      });
    },
    close() { for (const ws of sockets.clients) ws.terminate(); sockets.close(); },
  };
  return discord;
}
