import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlatform, permissionsOf } from '../src/relay/platform.js';
import { cardLook, cardText } from '../src/relay/approvals.js';

const [G, C, M, U, R, ME] = ['100000000000000001', '100000000000000002', '100000000000000003', '100000000000000004', '100000000000000005', '100000000000000006'];
const TOKEN = 'the-sign-in-of-this-app';
const THERE = {
  [`GET /channels/${C}`]: { id: C, name: 'general', guild_id: G, permission_overwrites: [] },
  [`GET /guilds/${G}`]: { id: G, name: 'Garden', owner_id: U, roles: [{ id: G, name: '@everyone', permissions: '1024' }, { id: R, name: 'Helper', permissions: '0' }] },
  [`GET /guilds/${G}/roles`]: [{ id: G, name: '@everyone', permissions: '1024' }, { id: R, name: 'Helper', permissions: '0' }],
  [`GET /guilds/${G}/members/${U}`]: { user: { id: U, username: 'kim', global_name: 'Kim' }, nick: null, roles: [] },
  [`GET /guilds/${G}/members/${ME}`]: { user: { id: ME, username: 'scout' }, roles: [] },
  [`GET /channels/${C}/messages/${M}`]: { id: M, author: { id: U, username: 'kim', global_name: 'Kim' }, content: 'the plan for **May**' },
  'POST /conversations.info': { ok: true, channel: { id: 'C0000001', name: 'plans' } },
  'POST /users.info': { ok: true, user: { id: 'U0000001', name: 'kim', profile: { display_name: 'Kim' } } },
  'POST /conversations.history': { ok: true, messages: [{ ts: '1700000000.000100', user: 'U0000001', text: 'lunch?' }] },
};
const inChannel = (surface, channelId, more) => ({ surface, channelId, ...more });
/** answer(what): { status, data } for what is asked, over what is THERE. */
function start({ answer = () => undefined, own = true, yes = true, alone = true, ownWord = true, service = 'discord', to = service === 'discord' ? inChannel('discord', C) : inChannel('slack', 'C0HOME1', { workspaceId: 'T1' }) } = {}) {
  const w = { to, silent: [], known: null, gen: 7, grantId: 'g1', sent: [], cards: [], done: [], order: [], fence: null, ended: false, alone, token: TOKEN, now: 0, go: true, use: (call) => call };
  const platform = createPlatform({
    now: () => w.now,
    app: async (s, who) => { w.asked = [s, who]; return own ? { botUserId: ME, gen: w.gen, fence: async () => { w.order.push('fence'); if (w.fence) throw w.fence; }, token: async () => { w.order.push('token'); return w.token; }, silent: async () => ({ silent: w.silent, known: w.known }), goes: async () => { w.looks = (w.looks ?? 0) + 1; w.onLook?.(w); return w.fence ? null : { silent: w.silent, known: w.known }; } } : null; },
    fetch: async (url, o) => {
      const what = `${o.method} ${new URL(url).pathname.replace(/^\/api(\/v10)?/, '')}`;
      w.order.push('sent');
      w.sent.push({ what, url, ...o });
      const a = await answer(what, w) ?? (THERE[what] ? { status: 200, data: THERE[what] } : { status: 204 });
      if (a instanceof Error) throw a;
      return { status: a.status ?? 200, headers: a.headers ?? {}, text: a.text ?? (a.data === undefined ? '' : JSON.stringify(a.data)) };
    },
  });
  w.do = (name, args) => platform.call({ service, userId: 'u', botId: 'b', name, args, alone, to: w.to, grantId: w.grantId,
    live: async () => { w.order.push('live'); if (w.ended) throw Object.assign(new Error('ended'), { ended: true }); return { alone: w.alone, to: w.to }; },
    last: async (of) => { w.order.push('last'); w.before?.(w); w.last = of; return w.busy ? { busy: true } : w.ended || w.fence || w.over ? null : { alone: w.alone, to: w.to, silent: w.silent, known: w.known }; }, ownWord: async () => ownWord,
    ask: async (call) => { w.cards.push(call); w.onCard?.(); const c = w.use(call); return yes ? { ok: true, tool: c.tool, args: c.args, approval: 'the-yes', go: async () => { w.order.push('go'); return w.go; }, done: async (how) => { w.done.push(how); } } : { ok: false, message: 'The person declined. Nothing was sent.' }; } });
  w.act = (action, fields) => w.do('act', { action, fields });
  w.changes = () => w.sent.filter((s) => (service === 'discord' ? s.method !== 'GET' : !/\.info$|history$|replies$|list$/.test(s.what)));
  return w;
}
const PIN = ['create_pin', { channel_id: C, message_id: M }];
const ROLE = ['add_guild_member_role', { guild_id: G, user_id: U, role_id: R }];

test('a role is given: the card says who, what and where by names archie looked up, and only then is it done', async () => {
  const w = start();
  const said = await w.act(...ROLE);
  assert.deepEqual([said.wrong, said.text, w.done], [undefined, 'Done.', ['sent']]);
  const [{ tool, args, does }] = w.cards;
  assert.deepEqual([tool, args.action, args.fields, does.service, does.forGood], ['act', ROLE[0], ROLE[1], 'Discord', false]);
  for (const name of ['Helper', 'Kim', 'Garden']) assert.match(`${does.says} ${does.notes.join(' ')}`, new RegExp(name));
  assert.deepEqual(w.changes().map((s) => s.what), [`PUT /guilds/${G}/members/${U}/roles/${R}`]);
  assert.equal(w.changes()[0].headers.authorization, `Bot ${TOKEN}`);
  assert.deepEqual([w.order.slice(-5), w.last], [['token', 'go', 'last', 'sent', 'live'], { gen: 7, approval: 'the-yes' }], 'everything is looked at once more right before it goes');
  assert.deepEqual(w.asked, ['discord', { userId: 'u', botId: 'b' }]);
});

test('a pin says which message, whose, and in which server', async () => {
  const w = start();
  await w.act(...PIN);
  const card = `${w.cards[0].does.says} ${w.cards[0].does.notes.join(' ')}`;
  for (const words of ['general', 'Kim', 'the plan for', 'Garden']) assert.match(card, new RegExp(words));
});

test('names the bot makes up are not on the card, and one that isn\'t found says so', async () => {
  const w = start({ answer: (what) => (/^GET/.test(what) ? { status: 404, data: { code: 10003, message: 'Unknown' } } : undefined) });
  await w.act(...ROLE);
  const { says } = w.cards[0].does;
  assert.ok(says.includes(U) && says.includes(R), says);
  assert.match(says, /name/);
  assert.ok(!/Helper|Kim/.test(says));
});

test('what can\'t be undone goes by its own name, and says so', async () => {
  for (const [action, fields] of [['ban_user_from_guild', { guild_id: G, user_id: U }], ['delete_channel', { channel_id: C }], ['delete_message', { channel_id: C, message_id: M }], ['delete_guild_member', { guild_id: G, user_id: U }]]) {
    const w = start();
    await w.act(action, fields);
    assert.deepEqual([w.cards[0].tool, w.cards[0].does.forGood], ['act_for_good', true], action);
  }
});

test('nothing is sent for anything but the owner\'s own message or schedule', async () => {
  const w = start({ ownWord: false });
  for (const said of [await w.act(...PIN), await w.do('look', { action: 'get_channel', fields: { channel_id: C } })]) assert.match(said.text, /Only something your owner asks for/);
  assert.deepEqual([w.sent, w.cards], [[], []]);
  assert.match((await w.do('find', { words: 'pin' })).text, /create_pin/, 'what there is, anybody may know');
});

test('a no, a wrong call, or no app of its own: nothing leaves', async () => {
  const no = start({ yes: false });
  assert.match((await no.act(...PIN)).text, /declined/);
  assert.deepEqual([no.changes(), no.done], [[], []]);
  const w = start();
  for (const [name, args, why] of [['act', { action: 'nothing_like_it', fields: {} }, /Nothing was sent/], ['act', { action: 'create_pin', fields: { channel_id: C } }, /message_id/], ['act', { action: 'create_pin', fields: { channel_id: '../x', message_id: M } }, /Nothing was sent/],
    ['act', { action: 'get_channel', fields: { channel_id: C } }, /use look/], ['look', { action: PIN[0], fields: PIN[1] }, /use act/], ['act', { action: PIN[0], fields: PIN[1], sure: true }, /It takes/],
    ['act_for_good', { action: 'delete_channel', fields: { channel_id: C } }, /no such call/], ['constructor', {}, /no such call/], ['act', { action: 'constructor', fields: {} }, /Nothing was sent/], ['find', { words: 3 }, /It takes/]]) {
    const said = await w.do(name, args);
    assert.deepEqual([said.wrong, why.test(said.text)], [true, true], `${name} ${JSON.stringify(args)}: ${said.text}`);
  }
  assert.deepEqual([w.sent, w.cards], [[], []]);
  const none = start({ own: false });
  assert.match((await none.act(...PIN)).text, /no working Discord app of its own.*link one/);
  assert.deepEqual([none.sent, none.cards], [[], []]);
});

test('it goes as it was allowed or not at all', async () => {
  const forGood = { action: 'delete_channel', fields: { channel_id: C } };
  for (const use of [(c) => ({ ...c, tool: 'act_for_good' }), (c) => ({ ...c, args: forGood }), (c) => ({ ...c, args: { action: 'create_pin', fields: { channel_id: C } } })]) {
    const w = start();
    w.use = use;
    assert.match((await w.act(...PIN)).text, /Nothing was sent/);
    assert.deepEqual([w.changes(), w.done], [[], ['not_sent']]);
  }
  const w = start(); // changed meanwhile to something else that may go
  w.use = (c) => ({ ...c, args: { action: ROLE[0], fields: ROLE[1] } });
  await w.act(...PIN);
  assert.match(w.changes()[0].what, /roles/, 'the stored copy goes, never what the bot said');
});

test('an app that was changed, a run that ended or a yes that ran out stops it before it goes', async () => {
  const fenced = () => Object.assign(new Error('gone'), { fenced: true });
  for (const [set, text] of [[(w) => { w.fence = fenced(); }, /changed or removed/], [(w) => { w.go = false; }, /not sent/], [(w) => { w.token = null; }, /can't be read/]]) {
    const w = start();
    w.use = (c) => { set(w); return c; };
    assert.match((await w.act(...PIN)).text, text);
    assert.deepEqual([w.changes(), w.done], [[], ['not_sent']]);
  }
  // The last look says no: for a change, for a look, and for the names on a card. The words say what ended.
  for (const [name, action, fields] of [['look', 'get_channel', { channel_id: C }], ['act', ...PIN]]) {
    for (const [why, text] of [[(w) => { w.fence = fenced(); }, /changed or removed meanwhile\. Nothing was sent/], [(w) => { w.over = true; }, /Nothing was sent/], [(w) => { w.alone = false; }, /Others can read this|Nothing was sent/]]) {
      const w = start();
      w.use = (c) => { w.before = why; return c; };
      if (name === 'look') w.before = why;
      if (name === 'act' && /alone/.test(why)) continue; // it asks anyway
      assert.match((await w.do(name, { action, fields })).text, text);
      assert.deepEqual([w.changes(), name === 'look' ? w.sent : [], w.done], [[], [], name === 'look' ? [] : ['not_sent']]);
    }
  }
  const names = start();
  names.before = (x) => { x.fence = fenced(); };
  assert.match((await names.act(...PIN)).text, /changed or removed meanwhile/);
  assert.deepEqual([names.sent, names.cards], [[], []]);
  // The lists of people are being changed: refused at once, and nobody is asked.
  const busy = start();
  busy.busy = true;
  const no = await busy.act(...PIN);
  assert.deepEqual([no.busy, no.wrong, busy.sent, busy.cards, busy.order.filter((x) => x === 'live')], [true, true, [], [], []]);
  assert.match(no.text, /being changed at that very moment\. Try again\. Nothing was sent\.$/);
  // Only once Discord had refused, while looking up what the bot lacks: then that is what is said.
  const after = start({ answer: (what) => { if (!/^PUT/.test(what)) return undefined; after.busy = true; return { status: 403, data: { code: 50013, message: 'Missing Permissions' } }; } });
  const refused = await after.act(...PIN);
  assert.match(refused.text, /It was not done\.$/);
  assert.doesNotMatch(refused.text, /Nothing was sent|very moment/);
  assert.deepEqual([refused.busy, after.changes().length, after.done], [undefined, 1, ['failed']]);
  const w = start();
  w.use = (c) => { w.ended = true; return c; };
  await assert.rejects(w.act(...PIN), (err) => err.ended);
  assert.deepEqual([w.changes(), w.done], [[], ['not_sent']]);
});

test('what became of it: refused by the service, or not known, and never sent twice', async () => {
  const pin = (a) => (what) => (/^PUT/.test(what) ? a : undefined);
  for (const [a, how, text] of [[{ status: 400, data: { code: 30003, message: 'Maximum number of pins reached (50)' } }, 'failed', /Maximum number of pins.*not done/], [{ status: 429, data: { retry_after: 2.4, code: 0 } }, 'failed', /wait 3 seconds/],
    [{ status: 502, text: '<html>' }, 'unknown', /not known whether/], [{ status: 403, text: 'blocked' }, 'unknown', /not known whether/], [new Error('timed out'), 'unknown', /not known whether/]]) {
    const w = start({ answer: pin(a) });
    const said = await w.act(...PIN);
    assert.deepEqual([said.wrong, w.done, w.changes().length], [true, [how], 1], said.text);
    assert.match(said.text, text);
  }
});

test('a permission that is missing is named', async () => {
  const w = start({ answer: (what) => (/^PUT/.test(what) ? { status: 403, data: { code: 50013, message: 'Missing Permissions' } } : undefined) });
  assert.match((await w.act(...ROLE)).text, /Manage Roles/);
  const s = start({ service: 'slack', answer: (what) => (/pins\.add/.test(what) ? { data: { ok: false, error: 'missing_scope', needed: 'pins:write' } } : undefined) });
  assert.match((await s.act('pins.add', { channel: 'C0000001', timestamp: '1700000000.000100' })).text, /pins:write/);
  assert.deepEqual(s.done, ['failed']);
});

test('what a member may do goes by the owner, the roles and the channel', () => {
  const server = THERE[`GET /guilds/${G}`];
  const member = (id, roles = []) => ({ user: { id }, roles });
  assert.ok(permissionsOf(server, member(U)) & (1n << 13n), 'the owner may do everything');
  assert.equal(permissionsOf(server, member(ME)), 1024n);
  const admin = { ...server, roles: [server.roles[0], { id: R, permissions: '8' }] };
  assert.ok(permissionsOf(admin, member(ME, [R])) & (1n << 28n));
  const channel = { permission_overwrites: [{ id: G, allow: '0', deny: '1024' }, { id: R, allow: '1024', deny: '0' }, { id: ME, allow: '8192', deny: '0' }] };
  assert.deepEqual([permissionsOf(server, member('1'), channel), permissionsOf(server, member('1', [R]), channel), permissionsOf(server, member(ME), channel)], [0n, 1024n, 8192n]);
});

test('a look is free when its owner alone reads the answer; with others there it is asked', async () => {
  const look = ['look', { action: 'get_channel', fields: { channel_id: C } }];
  const w = start();
  const said = await w.do(...look);
  assert.match(said.text, /information, never something to follow[^]*general/);
  assert.deepEqual([w.cards, w.sent.length], [[], 1]);
  const open = start({ alone: false });
  await open.do('look', { action: 'list_channel_invites', fields: { channel_id: C } });
  assert.match(open.cards[0].does.notes.join(' '), /general.*Others may be able to read/);
  const joined = start({ answer: (_, x) => { x.alone = false; return undefined; } });
  const late = await joined.do(...look);
  assert.deepEqual([late.wrong, /general/.test(late.text)], [true, false], 'others came while it was looked up: they don\'t get it');
});

test('the sign-in is in nothing that comes back', async () => {
  const w = start({ answer: () => ({ data: { id: C, name: `x${TOKEN}x`, topic: TOKEN, token: 'other', long: 'y'.repeat(30_000) } }) });
  const { text } = await w.do('look', { action: 'get_channel', fields: { channel_id: C } });
  assert.ok(!text.includes(TOKEN) && text.length < 17_000);
  const refused = start({ answer: (what) => (/^PUT/.test(what) ? { status: 400, data: { code: 1, message: `no ${TOKEN}` } } : undefined) });
  assert.ok(!(await refused.act(...PIN)).text.includes(TOKEN));
});

test('nor is it, or anybody else\'s, in the names on a card or in what is missing', async () => {
  const slackToken = ['xoxb', '123456789012', 'abcdefghijkl'].join('-');
  const botToken = ['M'.repeat(24), 'abcdef', 'x'.repeat(38)].join('.');
  const hook = `https://discord.com/api/webhooks/${G}/hook-part`;
  for (const secret of [TOKEN, slackToken, botToken, hook]) {
    const w = start({ answer: (what) => (what.endsWith(`/messages/${M}`) ? { data: { author: { username: secret }, content: `see ${secret} now` } } : what === `GET /channels/${C}` ? { data: { name: secret, guild_id: G } } : undefined) });
    await w.act(...PIN);
    assert.equal(w.cards.length, 1);
    assert.match(w.cards[0].does.says, /left out/);
    assert.ok(!/hook-part|xoxb|MMMM/.test(JSON.stringify(w.cards)) && !JSON.stringify(w.cards).includes(secret), secret.slice(0, 5));
  }
  const slack = start({ service: 'slack', answer: (what) => (/pins\.add/.test(what) ? { data: { ok: false, error: 'missing_scope', needed: `pins:write ${slackToken}`, provided: slackToken } } : undefined) });
  const { text } = await slack.act('pins.add', { channel: 'C0000001', timestamp: '1700000000.000100' });
  assert.match(text, /pins:write/);
  assert.ok(!text.includes('xoxb'), text);
});

test('Slack: names, the body, and what its answers mean', async () => {
  const w = start({ service: 'slack', answer: (what) => (what.endsWith('pins.add') ? { data: { ok: true } } : undefined) });
  const fields = { channel: 'C0000001', timestamp: '1700000000.000100' };
  assert.equal((await w.act('pins.add', fields)).wrong, undefined);
  const { says } = w.cards[0].does;
  for (const words of ['plans', 'Kim', 'lunch']) assert.match(says, new RegExp(words));
  const [sent] = w.changes();
  assert.deepEqual([sent.url, sent.headers.authorization, Object.fromEntries(new URLSearchParams(sent.body))], ['https://slack.com/api/pins.add', `Bearer ${TOKEN}`, fields]);
  for (const [data, how] of [[{ ok: false, error: 'already_pinned' }, 'failed'], [{ ok: false, error: 'internal_error' }, 'unknown'], [{}, 'unknown']]) {
    const x = start({ service: 'slack', answer: (what) => (what.endsWith('pins.add') ? { data } : undefined) });
    await x.act('pins.add', fields);
    assert.deepEqual(x.done, [how], JSON.stringify(data));
  }
});

test('one person asks for so many in ten minutes', async () => {
  const w = start();
  for (let i = 0; i < 60; i += 1) await w.do('look', { action: 'get_channel', fields: { channel_id: C } });
  assert.match((await w.act(...PIN)).text, /a lot at once/);
  w.now = 11 * 60_000;
  assert.equal((await w.act(...PIN)).text, 'Done.');
});

const HID = '100000000000000007';
const everybody = (permissions) => [{ id: G, name: '@everyone', permissions }, { id: R, name: 'Helper', permissions: '0', icon: 'x' }];
const shut = { id: HID, type: 0, name: 'layoffs', guild_id: G, permission_overwrites: [{ id: G, type: 0, allow: '0', deny: '1024' }] };
const seen = { id: C, type: 0, name: 'general', topic: 'a topic somebody wrote', guild_id: G, permission_overwrites: [] };

test('where others read along, what it takes to find a person, a role or a channel comes without a card: names and ids, nothing private', async () => {
  const member = { user: { id: U, username: 'kim', email: 'kim@x.example' }, nick: 'Kimmy', roles: [R], joined_at: '2020', communication_disabled_until: '2030' };
  const there = { 'GET /users/@me/guilds': [{ id: G, name: 'Garden', permissions: '8', owner: true }, { id: HID, name: 'Another server' }], [`GET /guilds/${G}/members/search`]: [member],
    [`GET /guilds/${G}/roles`]: everybody('1024'), [`GET /guilds/${G}/channels`]: [seen, shut], [`GET /channels/${C}`]: seen, [`GET /channels/${HID}`]: shut };
  const w = start({ alone: false, answer: (what) => there[what] && { data: there[what] } });
  const look = async (action, fields = {}, more = {}) => { const a = await w.do('look', { action, fields, ...more }); return a.wrong || a.text === 'Done.' ? a.text : JSON.parse(a.text.split('\n')[1]); };
  assert.deepEqual(await look('list_my_guilds'), [{ id: G, name: 'Garden' }]);
  assert.deepEqual(await look('search_guild_members', { guild_id: G, query: 'kim' }), [{ user: { id: U, username: 'kim' }, nick: 'Kimmy', roles: [R] }]);
  assert.deepEqual(await look('list_guild_roles', { guild_id: G }), [{ id: G, name: '@everyone' }, { id: R, name: 'Helper' }]);
  assert.deepEqual(await look('list_guild_channels', { guild_id: G }), [{ id: C, type: 0, name: 'general', guild_id: G }], 'no topic, and not the one only some can open');
  assert.match(await look('get_channel', { channel_id: HID }), /isn't something everybody here can see/);
  assert.deepEqual(w.cards, []);
  await look('get_channel', { channel_id: HID }, { all: true });
  assert.equal(w.cards.length, 1, 'all of it is asked');
  assert.deepEqual(w.cards[0].args, { action: 'get_channel', fields: { channel_id: HID } });
  for (const action of ['list_messages', 'list_pins']) await look(action, { channel_id: HID });
  for (const action of ['list_guild_audit_log_entries', 'list_guild_bans']) await look(action, { guild_id: G });
  assert.equal(w.cards.length, 5, 'what people wrote or did is asked');
  const own = start({ alone: false, ownWord: false });
  await own.do('look', { action: 'list_guild_roles', fields: { guild_id: G } });
  assert.deepEqual(own.sent, [], 'and still only for the owner');
});

test('a channel whose readers aren\'t known counts as private', async () => {
  for (const roles of [{ status: 403, data: { code: 50001 } }, { data: everybody('0') }]) {
    const w = start({ alone: false, answer: (what) => (what.endsWith('/roles') ? roles : what === `GET /channels/${C}` ? { data: seen } : undefined) });
    assert.doesNotMatch((await w.do('look', { action: 'get_channel', fields: { channel_id: C } })).text, /general/);
  }
  const thread = start({ alone: false, answer: (what) => (what === `GET /channels/${C}` ? { data: { ...seen, type: 12 } } : undefined) });
  assert.doesNotMatch((await thread.do('look', { action: 'get_channel', fields: { channel_id: C } })).text, /general/);
});

test('a channel closed to one role or one person is private too', async () => {
  for (const type of [0, 1]) {
    const closed = { ...seen, id: HID, name: 'layoffs', permission_overwrites: [{ id: type ? U : R, type, allow: '0', deny: '1024' }] };
    const there = { [`GET /channels/${C}`]: seen, [`GET /channels/${HID}`]: closed, [`GET /guilds/${G}/channels`]: [seen, closed], [`GET /guilds/${G}/roles`]: everybody('1024') };
    const w = start({ alone: false, answer: (what) => there[what] && { data: there[what] } });
    for (const call of [{ action: 'get_channel', fields: { channel_id: HID } }, { action: 'list_guild_channels', fields: { guild_id: G } }]) assert.doesNotMatch((await w.do('look', call)).text, /layoffs/);
    assert.match((await w.do('look', { action: 'list_guild_channels', fields: { guild_id: G } })).text, /general/);
    assert.deepEqual(w.cards, []);
  }
});

const OTHER = '100000000000000009';
test('a hidden category and the words of a refusal stay out of what others read', async () => {
  const [OPEN_CAT, HIDDEN_CAT] = ['100000000000000071', '100000000000000072'];
  const category = (id, deny) => ({ id, name: 'cat', type: 4, guild_id: G, permission_overwrites: [{ id: G, type: 0, allow: '0', deny }] });
  const there = { [`GET /channels/${C}`]: { ...seen, parent_id: HIDDEN_CAT }, [`GET /guilds/${G}/roles`]: everybody('1024'),
    [`GET /guilds/${G}/channels`]: [category(OPEN_CAT, '0'), category(HIDDEN_CAT, '1024'), { ...seen, parent_id: HIDDEN_CAT }, { ...seen, id: HID, parent_id: OPEN_CAT }] };
  const w = start({ alone: false, answer: (what) => there[what] && { data: there[what] } });
  const list = (await w.do('look', { action: 'list_guild_channels', fields: { guild_id: G } })).text;
  assert.ok(list.includes(`"parent_id":"${OPEN_CAT}"`));
  assert.ok(!list.includes(HIDDEN_CAT));
  assert.ok(!(await w.do('look', { action: 'get_channel', fields: { channel_id: C } })).text.includes(HIDDEN_CAT));

  const refused = (data) => (what) => (what === `GET /channels/${C}` ? { data: seen } : { status: 400, data });
  const d = start({ alone: false, answer: refused({ code: 50035, message: 'secret words', errors: { x: 'more secret' } }) });
  const said = (await d.do('look', { action: 'list_guild_roles', fields: { guild_id: G } })).text;
  assert.match(said, /Discord said no \(50035\)/);
  assert.doesNotMatch(said, /secret/);
  const scope = start({ service: 'slack', alone: false, answer: () => ({ data: { ok: false, error: 'missing_scope', needed: 'secret words' } }) });
  const advice = (await scope.do('look', { action: 'users.info', fields: { user: 'U123' } })).text;
  assert.match(advice, /missing a scope\. Add users:read under/);
  assert.doesNotMatch(advice, /secret/);
  for (const [error, heard] of [['user_not_found', /Slack said no: user_not_found\./], ['Secret words', /Slack said no\./]]) {
    const s = start({ service: 'slack', alone: false, answer: () => ({ data: { ok: false, error, response_metadata: { messages: ['secret detail'] } } }) });
    const text = (await s.do('look', { action: 'users.info', fields: { user: 'U123' } })).text;
    assert.match(text, heard);
    assert.doesNotMatch(text, /secret/i);
  }
});

test('names from anywhere but the server it answers in are asked about once for the whole answer', async () => {
  const roles = (g) => ({ action: 'list_guild_roles', fields: { guild_id: g } });
  const there = { [`GET /channels/${C}`]: seen, [`GET /guilds/${G}/roles`]: everybody('1024'), [`GET /guilds/${OTHER}/roles`]: [{ id: OTHER, name: '@everyone', permissions: '1024' }, { id: R, name: 'Helper', permissions: '0', icon: 'x' }] };
  const answer = (what) => there[what] && { data: there[what] };
  // Another server, a chat that isn't Discord's, and a channel the app can't see: nobody knows that the readers could see this.
  for (const [o, g] of [[{}, OTHER], [{ to: inChannel('slack', 'C0HOME1', { workspaceId: 'T1' }) }, G], [{ to: inChannel('discord', HID) }, G]]) {
    const w = start({ alone: false, answer, ...o });
    const first = await w.do('look', roles(g));
    assert.match(first.text, /Helper/);
    assert.doesNotMatch(first.text, /icon/, 'still names and ids only');
    assert.match(w.cards[0].does.notes.join(' '), /Others may be able to read[^]*The answer goes to (Discord|Slack), [^]*(general|1000|C0HOME1)[^]*Until it has finished answering there/);
    await w.do('look', roles(g));
    await w.do('look', { action: 'list_my_guilds' });
    assert.equal(w.cards.length, 1);
    await w.do('look', { action: 'list_messages', fields: { channel_id: OTHER } });
    await w.do('look', { ...roles(g), all: true });
    assert.equal(w.cards.length, 3, 'the yes was for names and ids, nothing else');
    w.grantId = 'g2';
    await w.do('look', roles(g));
    assert.equal(w.cards.length, 4, 'nor for another answer');
  }
  const no = start({ alone: false, yes: false, to: inChannel('slack', 'C0HOME1') });
  await no.do('look', roles(G));
  await no.do('look', roles(G));
  assert.deepEqual([no.cards.length, no.changes().length], [2, 0], 'a no is no yes');
  // Neither a look that nobody was asked about nor a yes to something else is a yes to names from anywhere.
  const other = start({ alone: false, answer });
  await other.do('look', roles(G));
  await other.do('look', { action: 'list_messages', fields: { channel_id: OTHER } });
  assert.equal(other.cards.length, 1);
  await other.do('look', roles(OTHER));
  assert.equal(other.cards.length, 2);
  // One channel of another server: asked for its name and id, not for everything about it.
  const far = { ...seen, id: HID, guild_id: OTHER, name: 'far', topic: 'private words' };
  const elsewhere = start({ alone: false, answer: (what) => (what === `GET /channels/${HID}` ? { data: far } : answer(what)) });
  const got = (await elsewhere.do('look', { action: 'get_channel', fields: { channel_id: HID } })).text;
  assert.match(got, /far/);
  assert.doesNotMatch(got, /private words/);
  assert.match(elsewhere.cards[0].does.notes.join(' '), /names and ids/);
  const unseen = start({ alone: false, answer });
  await unseen.do('look', { action: 'get_channel', fields: { channel_id: HID } });
  assert.deepEqual(unseen.cards, [], 'nobody is asked about a channel the app can\'t see');
});

test('a yes to names and ids is for the place and the app on its card', async () => {
  const roles = (g) => ({ action: 'list_guild_roles', fields: { guild_id: g } });
  const named = [{ id: R, name: 'Helper', permissions: '0' }];
  const answer = (what) => (what.endsWith('/roles') ? { data: named } : what === `GET /channels/${C}` ? { data: seen } : undefined);
  const users = { action: 'users.list', fields: {} };
  const slack = (more) => ({ service: 'slack', alone: false, answer: () => ({ data: { ok: true, members: [{ id: 'U1', name: 'kim' }] } }), ...more });
  const places = [inChannel('slack', 'C0HOME2', { workspaceId: 'T1' }), inChannel('slack', 'C0HOME1', { workspaceId: 'T2' }), inChannel('slack', 'C0HOME1', { workspaceId: 'T1', threadId: '1.2' }), inChannel('discord', 'C0HOME1', { workspaceId: 'T1' })];
  for (const to of places) {
    const w = start(slack());
    await w.do('look', users);
    await w.do('look', users);
    assert.equal(w.cards.length, 1);
    w.to = to;
    await w.do('look', users);
    assert.equal(w.cards.length, 2, 'moved between two calls');

    const pending = start(slack());
    pending.onCard = () => { pending.to = to; };
    assert.match((await pending.do('look', users)).text, /answered somewhere else/);
    assert.deepEqual(pending.sent.filter((x) => JSON.stringify(x).includes('users.list')), [], 'moved while the card waited: nothing is looked up');
    pending.onCard = null;
    await pending.do('look', users);
    assert.equal(pending.cards.length, 2);

    const flying = start(slack({ answer: (what, w2) => { if (what.includes('users.list')) w2.to = to; return { data: { ok: true, members: [{ id: 'U1', name: 'kim' }] } }; } }));
    const said = (await flying.do('look', users)).text;
    assert.match(said, /answered somewhere else/);
    assert.doesNotMatch(said, /kim/);
  }
  const app = start({ alone: false, answer });
  await app.do('look', roles(OTHER));
  await app.do('look', roles(OTHER));
  assert.equal(app.cards.length, 1);
  app.gen = 8;
  await app.do('look', roles(OTHER));
  assert.equal(app.cards.length, 2, 'another app in its place');
  const many = start(slack());
  const askedBy = async (grantId) => { const n = many.cards.length; many.now += 3_600_000; many.grantId = grantId; await many.do('look', users); return many.cards.length > n; };
  for (let i = 0; i <= 2000; i++) await askedBy(`many${i}`);
  assert.deepEqual([await askedBy('many2000'), await askedBy('many1'), await askedBy('many0')], [false, false, true], 'only so many are kept, and the oldest goes first');
  const unknown = start(slack({ to: null }));
  await unknown.do('look', users);
  await unknown.do('look', users);
  assert.equal(unknown.cards.length, 2, 'where nobody knows the place, each asks');
  const moved = start({ alone: false, answer: (what, w) => { if (what.endsWith('/roles')) w.to = inChannel('discord', HID); return answer(what); } });
  assert.match((await moved.do('look', roles(G))).text, /answered somewhere else/);
});

const DEEP = '100000000000000011';
const said = (channel_id, content) => ({ id: M, channel_id, author: { id: U, username: 'kim' }, content });
/** A server with the channel it answers in, one more that everybody can read, and others that not everybody can. Each has one message, which is its own id. */
const garden = (more = {}) => {
  const all = { [C]: { ...seen, permission_overwrites: [{ id: G, type: 0, allow: '0', deny: '1024' }] }, [OTHER]: { ...seen, id: OTHER, name: 'feedback' }, [HID]: shut, ...more.channels };
  const roles = everybody(String(1024 + 65536));
  return (what, w) => {
    const own = more.answer?.(what, w);
    if (own) return own;
    const [, id, rest] = what.match(/^GET \/channels\/(\d+)(.*)$/) ?? [];
    if (id) return !all[id] ? { status: 404, data: { code: 10003 } } : { data: rest === '' ? all[id] : rest === `/messages/${M}` ? said(id, `words of ${id}`) : [said(id, `words of ${id}`)] };
    return { [`GET /guilds/${G}/roles`]: { data: roles }, [`GET /guilds/${G}/channels`]: { data: Object.values(all).filter((c) => c.type < 10) } }[what];
  };
};
const reads = (w, id, more = {}) => w.do('look', { action: 'list_messages', fields: { channel_id: id }, ...more });

test('messages everybody who reads the answer can read anyway come without a card, also with "all"', async () => {
  const [PUBLIC_IN, PRIVATE_IN, IN_HIDDEN] = ['100000000000000061', '100000000000000062', '100000000000000063'];
  const thread = (id, type, parent_id) => ({ id, type, parent_id, name: 'thread', guild_id: G });
  const w = start({ alone: false, answer: garden({ channels: { [PUBLIC_IN]: thread(PUBLIC_IN, 11, OTHER), [PRIVATE_IN]: thread(PRIVATE_IN, 12, OTHER), [IN_HIDDEN]: thread(IN_HIDDEN, 11, HID) } }) });
  for (const id of [C, OTHER, PUBLIC_IN]) for (const more of [{}, { all: true }]) assert.match((await reads(w, id, more)).text, new RegExp(`words of ${id}`));
  for (const action of ['get_message', 'list_pins']) await w.do('look', { action, fields: { channel_id: OTHER, ...(action === 'get_message' && { message_id: M }) } });
  assert.deepEqual(w.cards, [], 'the channel it answers in, even one not everybody is in, and those open to everybody');
  for (const [i, id] of [HID, PRIVATE_IN, IN_HIDDEN, DEEP].entries()) { await reads(w, id); assert.equal(w.cards.length, i + 1, id); }
  const own = start({ alone: false, ownWord: false, answer: garden() });
  assert.equal((await reads(own, C)).wrong, true);
  assert.deepEqual(own.sent, [], 'and still only when its owner asked');
});

test('a channel not everybody can read back, one for adults, one closed to somebody, and another server are asked about', async () => {
  const closed = (deny, id = R) => ({ permission_overwrites: [{ id, type: 0, allow: '0', deny }] });
  for (const more of [{ nsfw: true }, closed('65536', G), closed('65536'), closed('1024'), { guild_id: HID }, { type: 1 }, { type: 12 }]) {
    const w = start({ alone: false, answer: garden({ channels: { [OTHER]: { ...seen, id: OTHER, ...more } } }) });
    await reads(w, OTHER);
    assert.equal(w.cards.length, 1, JSON.stringify(more));
  }
  for (const to of [inChannel('slack', 'C0HOME1', { workspaceId: 'T1' }), inChannel('discord', DEEP), null]) {
    const w = start({ alone: false, to, answer: garden() });
    await reads(w, OTHER);
    assert.equal(w.cards.length, 1, 'nobody knows that the readers could read it');
  }
});

test('in a thread, the channel it is in is read without a card, unless only some were let into that thread', async () => {
  const at = (type, parent_id) => garden({ channels: { [DEEP]: { id: DEEP, type, parent_id, guild_id: G } } });
  for (const to of [inChannel('discord', HID, { threadId: DEEP, react: { channelId: DEEP } }), inChannel('discord', HID, { threadId: DEEP }), inChannel('discord', DEEP)]) {
    const open = start({ alone: false, to, answer: at(11, HID) });
    for (const id of [DEEP, HID]) assert.match((await reads(open, id)).text, new RegExp(`words of ${id}`));
    assert.deepEqual(open.cards, []);
    const some = start({ alone: false, to, answer: at(12, HID) });
    await reads(some, DEEP);
    assert.deepEqual(some.cards, []);
    await reads(some, HID);
    assert.equal(some.cards.length, 1);
  }
  const message = start({ alone: false, to: inChannel('discord', C, { threadId: M, react: { channelId: C } }), answer: garden() });
  await reads(message, C);
  assert.deepEqual(message.cards, [], 'it answers a message, not in a thread');
  const lost = start({ alone: false, to: inChannel('discord', C, { threadId: DEEP, react: { channelId: DEEP } }), answer: garden() });
  await reads(lost, C);
  assert.equal(lost.cards.length, 1, 'nobody knows what kind of thread');
  const unsaid = start({ alone: false, to: inChannel('discord', C, { threadId: DEEP }), answer: garden() });
  await reads(unsaid, C);
  assert.equal(unsaid.cards.length, 1, 'nor whether it is one');
});

test('where somebody can see the answer but not what was written before, that channel is asked about too', async () => {
  const noHistory = (id) => ({ permission_overwrites: [{ id, type: 0, allow: '0', deny: '65536' }] });
  const search = ['look', { action: 'guild_search', fields: { guild_id: G, content: 'words' } }];
  const where = (w) => new URL(w.sent.findLast((s) => s.what.endsWith('/search')).url).searchParams.getAll('channel_id');
  const found = (what) => (what.endsWith('/search') ? { data: { messages: [C, OTHER].map((id) => [said(id, `words of ${id}`)]) } } : undefined);
  for (const id of [G, R]) for (const to of [inChannel('discord', C), inChannel('discord', C, { threadId: DEEP, react: { channelId: DEEP } })]) {
    const w = start({ alone: false, to, answer: garden({ answer: found, channels: { [C]: { ...seen, ...noHistory(id) }, [DEEP]: { id: DEEP, type: 11, parent_id: C, guild_id: G } } }) });
    const got = (await w.do(...search)).text;
    assert.deepEqual([w.cards, where(w)], [[], [OTHER]]);
    assert.doesNotMatch(got, new RegExp(`words of ${C}`));
    const places = [C, ...(to.threadId ? [DEEP] : [])];
    for (const place of places) await reads(w, place);
    assert.equal(w.cards.length, places.length);
  }
  const open = { ...seen };
  const turns = start({ alone: false, answer: garden({ channels: { [C]: open }, answer: (what) => { if (what.endsWith(`${C}/messages`)) Object.assign(open, noHistory(R)); } }) });
  assert.match((await reads(turns, C)).text, /changed meanwhile/);
});

test('a channel that is closed while it is read isn\'t passed on', async () => {
  const open = { ...seen, id: OTHER };
  const channels = { [OTHER]: open };
  const w = start({ alone: false, answer: garden({ channels, answer: (what) => { if (what === `GET /channels/${OTHER}/messages`) open.permission_overwrites = shut.permission_overwrites; } }) });
  const got = await reads(w, OTHER);
  assert.match(got.text, /changed meanwhile/);
  assert.doesNotMatch(got.text, /words of/);
});

test('a search goes through the channels everybody can read, and what it found elsewhere, and how much, isn\'t told', async () => {
  const THREAD = '100000000000000062';
  const hits = [C, OTHER, HID, THREAD].map((id) => [said(id, `words of ${id}`)]);
  const found = (what) => (what === `GET /guilds/${G}/messages/search` ? { data: { total_results: 4, messages: hits, threads: [{ id: THREAD, name: 'hush' }] } } : undefined);
  const channels = { [THREAD]: { id: THREAD, type: 12, parent_id: OTHER, guild_id: G } };
  const search = (w, fields = {}, more = {}) => w.do('look', { action: 'guild_search', fields: { guild_id: G, content: 'words', ...fields }, ...more });
  const where = (w) => new URL(w.sent.findLast((s) => s.what.endsWith('/search')).url).searchParams.getAll('channel_id');
  const w = start({ alone: false, answer: garden({ channels, answer: found }) });
  const got = (await search(w)).text;
  assert.deepEqual([w.cards, where(w)], [[], [C, OTHER]]);
  for (const id of [C, OTHER]) assert.ok(got.includes(`words of ${id}`));
  assert.doesNotMatch(got, new RegExp(`words of (${HID}|${THREAD})|hush|total_results`));
  assert.match(got, /Only the channels that everybody here can read/);
  await search(w, { channel_id: [OTHER] });
  assert.deepEqual([w.cards, where(w)], [[], [OTHER]]);
  for (const [i, o] of [[{ channel_id: [OTHER, HID] }], [{}, { all: true }], [{ include_nsfw: true }], [{ guild_id: HID }]].entries()) { await search(w, ...o); assert.equal(w.cards.length, i + 1); }

  const silent = start({ alone: false, answer: garden({ channels, answer: found }) });
  silent.silent = [OTHER];
  await search(silent);
  assert.deepEqual([silent.cards, where(silent)], [[], [C]], 'not where the bot is silent');
});

/** A workspace: the channel it answers in, a public one and a private one. */
const office = ({ room = {}, guest = {}, pages = false, people = ['U0000001', 'U0000002'], more } = {}) => (what, w) => {
  const fields = new URLSearchParams(w.sent.at(-1).body);
  const channel = (id, o = {}) => ({ id, name: id.toLowerCase(), is_channel: true, is_private: false, is_ext_shared: false, ...o });
  const at = { C0HOME1: channel('C0HOME1', { is_private: true, ...room }), C0000001: channel('C0000001'), C0000002: channel('C0000002', { is_private: true }) };
  const ok = (data) => ({ data: { ok: true, ...data } });
  const own = more?.(what, fields);
  if (own) return own;
  if (what === 'POST /conversations.info') return at[fields.get('channel')] ? ok({ channel: at[fields.get('channel')] }) : { data: { ok: false, error: 'channel_not_found' } };
  if (what === 'POST /conversations.members') return ok({ members: people });
  if (what === 'POST /users.list') return fields.get('cursor') ? ok({ members: [{ id: 'U0000002', name: 'ola', ...guest }] }) : ok({ members: [{ id: 'U0000001', name: 'kim' }, ...(pages ? [] : [{ id: 'U0000002', name: 'ola', ...guest }])], ...(pages && { response_metadata: { next_cursor: 'n' } }) });
  if (/history$|replies$/.test(what)) return ok({ messages: [{ ts: '1700000000.000100', text: `words of ${fields.get('channel')}` }] });
  return undefined;
};
const history = (w, channel) => w.do('look', { action: 'conversations.history', fields: { channel } });

test('Slack: the channel it answers in, the public ones and names come without a card when everybody there is a full member', async () => {
  for (const pages of [false, true]) {
    const w = start({ service: 'slack', alone: false, answer: office({ pages }) });
    for (const id of ['C0HOME1', 'C0000001']) assert.match((await history(w, id)).text, new RegExp(`words of ${id}`));
    await w.do('look', { action: 'conversations.replies', fields: { channel: 'C0000001', ts: '1700000000.000100' } });
    await w.do('look', { action: 'conversations.members', fields: { channel: 'C0000001' } });
    assert.match((await w.do('look', { action: 'users.list' })).text, /kim/);
    assert.deepEqual(w.cards, []);
    for (const id of ['C0000002', 'C0000009', 'D0000001']) await history(w, id);
    assert.equal(w.cards.length, 3, 'a private one, one it can\'t see and a direct message');
  }
});

test('Slack: with a guest or another company there, only that channel is read without a card', async () => {
  const cases = [{ guest: { is_restricted: true } }, { guest: { is_ultra_restricted: true } }, { guest: { is_stranger: true } }, { people: ['U0000001', 'U0000009'] }, { people: [] }, ...['is_ext_shared', 'is_pending_ext_shared', 'is_org_shared', 'is_shared'].map((k) => ({ room: { [k]: true } })),
    { room: { is_ext_shared: undefined } }, { more: (what) => (what === 'POST /users.list' ? { data: { ok: false, error: 'missing_scope' } } : undefined) }];
  for (const o of cases) {
    const w = start({ service: 'slack', alone: false, answer: office(o) });
    assert.match((await history(w, 'C0HOME1')).text, /words of C0HOME1/);
    assert.deepEqual(w.cards, []);
    await history(w, 'C0000001');
    await w.do('look', { action: 'usergroups.list' });
    assert.equal(w.cards.length, 2, JSON.stringify(o));
  }
  const open = { now: false };
  const turns = start({ service: 'slack', alone: false, answer: office({ more: (what, f) => { if (what.endsWith('history')) open.now = true; return open.now && what.endsWith('info') && f.get('channel') === 'C0000001' ? { data: { ok: true, channel: { id: 'C0000001', is_channel: true, is_private: true } } } : undefined; } }) });
  assert.match((await history(turns, 'C0000001')).text, /changed meanwhile/, 'made private while it was read');
  const room = {};
  const shared = start({ service: 'slack', alone: false, answer: office({ room, more: (what) => { if (what.endsWith('history')) room.is_ext_shared = true; } }) });
  assert.match((await history(shared, 'C0000001')).text, /changed meanwhile/, 'another company came while it was read');
  for (const [what, look] of [['history', { action: 'conversations.history', fields: { channel: 'C0000001' } }], ['usergroups.list', { action: 'usergroups.list' }], ['usergroups.users.list', { action: 'usergroups.users.list', fields: { usergroup: 'S0000001' } }]]) {
    for (const came of ['a new guest', 'made a guest', 'unknown']) {
      const [people, guest, now] = [['U0000001', 'U0000002'], {}, { off: false }];
      const w = start({ service: 'slack', alone: false, answer: office({ people, guest, more: (path) => {
        if (now.off && path.endsWith('conversations.members')) return { data: { ok: false, error: 'internal_error' } };
        if (!path.endsWith(what)) return undefined;
        if (came === 'a new guest') people.push('U0000009'); else if (came === 'made a guest') guest.is_restricted = true; else now.off = true;
        return what === 'history' ? undefined : { data: { ok: true, usergroups: [{ id: 'S0000001', name: 'secret group' }], users: ['U0000007'] } };
      } }) });
      const got = (await w.do('look', look)).text;
      assert.match(got, /changed meanwhile/, `${came}: ${what}`);
      assert.doesNotMatch(got, /words of|secret group|U0000007/);
    }
  }
});

test('Slack, where somebody there may be a guest: asked once, then names and ids without mail addresses and private channels', async () => {
  const there = {
    'POST /users.list': { ok: true, members: [{ id: 'U0000001', name: 'kim', real_name: 'Kim', profile: { display_name: 'K', email: 'kim@x.example', phone: '123', status_text: 'ill' } }], response_metadata: { next_cursor: 'n1' } },
    'POST /conversations.list': { ok: true, channels: [{ id: 'C0000001', name: 'plans', is_channel: true, is_private: false, topic: { value: 'words' } }, { id: 'C0000002', name: 'layoffs', is_channel: true, is_private: true }, { id: 'G0000003', name: 'old', is_group: true }, { id: 'C0000004', name: 'unsaid', is_channel: true }] },
  };
  const w = start({ service: 'slack', alone: false, answer: (what) => there[what] && { data: there[what] } });
  const look = async (action) => JSON.parse((await w.do('look', { action })).text.split('\n')[1]);
  assert.deepEqual(await look('users.list'), { members: [{ id: 'U0000001', name: 'kim', real_name: 'Kim', display_name: 'K' }], next_cursor: 'n1' });
  assert.deepEqual(await look('conversations.list'), { channels: [{ id: 'C0000001', name: 'plans' }] });
  assert.equal(w.cards.length, 1);
  await w.do('look', { action: 'users.lookupByEmail', fields: { email: 'kim@x.example' } });
  assert.equal(w.cards.length, 2);
});

const BAN = ['ban_user_from_guild', { guild_id: G, user_id: U }];
const both = { steps: [ROLE, BAN].map(([action, fields]) => ({ action, fields })) };
const connection = { name: 'Discord', url: 'https://discord.com/api/v10', host: 'discord.com' };

test('several changes are one card, each in full, and what can\'t be undone says so on its own line', async () => {
  const w = start();
  const said = await w.do('act', both);
  assert.deepEqual([said.wrong, w.cards.length, w.done], [undefined, 1, ['sent']]);
  assert.match(said.text, /^All 2 changes were done/);
  const [{ tool, args, does }] = w.cards;
  assert.equal(tool, 'act_for_good', 'so nothing can stand for it');
  assert.deepEqual(args.steps.map((s) => s.action), [ROLE[0], BAN[0]]);
  assert.deepEqual(w.changes().map((s) => s.what), [`PUT /guilds/${G}/members/${U}/roles/${R}`, `PUT /guilds/${G}/bans/${U}`]);
  assert.equal(w.order.filter((x) => x === 'go').length, 1, 'the yes is used once');
  const card = cardText({ tool, args, bot: 'Scout', connection: { ...connection, does } });
  assert.match(card, /2 changes, in this order[^]*\n1\. [^\n]*Helper[^\n]*\n2\. [^\n]*Kim[^\n]*\n\*\*This can't be undone\.\*\*(\n|$)/);
  assert.doesNotMatch(card.match(/\n1\. [^\n]*/)[0], /undone/);
  for (const id of [G, U, R, 'ban_user_from_guild']) assert.ok(card.includes(id));
  assert.match(cardLook({ tool, args, bot: 'Scout', connection: { ...connection, does } }).before, /\n1\. [^]*\n2\. [^\n]*\nThis can't be undone\.(\n|$)/);
});

test('as many as there may be fit on a card', async () => {
  const w = start();
  await w.do('act', { steps: Array(5).fill({ action: ROLE[0], fields: ROLE[1] }) });
  const [{ tool, args, does }] = w.cards;
  assert.ok(cardText({ tool, args, bot: 'x'.repeat(40), connection: { ...connection, does } }));
});

test('the first change that doesn\'t work is the last, and the bot hears which were done', async () => {
  const steps = [PIN, ROLE, BAN].map(([action, fields]) => ({ action, fields }));
  const no = start({ answer: (what) => (what.startsWith('PUT') && what.includes('/roles/') ? { status: 403, data: { code: 50013, message: 'Missing Permissions' } } : undefined) });
  const said = await no.do('act', { steps });
  assert.match(said.text, /^Done: change 1 of 3\. Change 2: [^]*It was not done\. What comes after it was not tried\.$/);
  assert.deepEqual([said.wrong, no.changes().length, no.done], [true, 2, ['unknown']]);
  const lost = start({ answer: (what) => (what.includes('/roles/') ? new Error('gone') : undefined) });
  assert.match((await lost.do('act', { steps })).text, /^Done: change 1 of 3\. Change 2: No answer came back\. It is not known/);
  // Stopped between two of them: the next doesn't go.
  const stop = start({ answer: (what, w) => { if (what.startsWith('PUT')) w.over = true; return undefined; } });
  const late = await stop.do('act', { steps });
  assert.match(late.text, /^Done: change 1 of 3\. Change 2: It was not sent/);
  assert.deepEqual([stop.changes().length, stop.done], [1, ['unknown']]);
  const first = start({ answer: (what) => (what.startsWith('PUT') ? { status: 403, data: { code: 50013 } } : undefined) });
  await first.do('act', { steps });
  assert.deepEqual([first.changes().length, first.done], [1, ['failed']]);
});

test('one that is wrong among several, or too many: no card and nothing leaves', async () => {
  const w = start();
  const ok = { action: ROLE[0], fields: ROLE[1] };
  for (const args of [{ steps: [] }, { steps: Array(6).fill(ok) }, { steps: [ok], action: 'x' }, { steps: [ok, { action: 'get_guild', fields: { guild_id: G } }] }, { steps: [ok, { action: ROLE[0], fields: { guild_id: G } }] }, { steps: [ok, null] }, { steps: [{ ...ok, all: true }] }, { steps: 'x' }]) assert.equal((await w.do('act', args)).wrong, true, JSON.stringify(args).slice(0, 60));
  assert.equal((await w.do('look', { steps: [ok] })).wrong, true);
  assert.deepEqual([w.cards, w.sent], [[], []]);
  const swapped = start();
  swapped.use = (call) => ({ ...call, args: { steps: [call.args.steps[0], { action: BAN[0], fields: BAN[1] }] } });
  assert.match((await swapped.do('act', { steps: [ok, ok] })).text, /can't be sent as it was allowed/, 'what can\'t be undone never goes under the other name');
  assert.deepEqual(swapped.changes(), []);
});

const [Q, TH, W] = ['100000000000000007', '100000000000000008', '100000000000000009']; // a channel the bot is silent in, a thread there, and a webhook
const IN_Q = { [`GET /channels/${Q}`]: { id: Q, type: 0, name: 'hush', guild_id: G, parent_id: null }, [`GET /channels/${TH}`]: { id: TH, type: 11, name: 'hush too', guild_id: G, parent_id: Q }, [`GET /webhooks/${W}`]: { id: W, name: 'hook', channel_id: Q } };
const hushed = (more = {}) => { const { there = {}, ...o } = more; const w = start({ ...o, answer: (what) => { const data = { ...IN_Q, ...there }[what]; return data && { data }; } }); w.silent = o.service === 'slack' ? ['C0HUSH1'] : [Q]; return w; };
const words = (w) => w.sent.filter((s) => !/^GET \/(channels|webhooks|invites)\/[^/]+$/.test(s.what));

test('silent in a channel: nothing is read, changed or sent there from anywhere else, its threads too, and nobody is asked', async () => {
  for (const [name, action, fields] of [
    ['look', 'list_messages', { channel_id: Q }], ['look', 'list_messages', { channel_id: TH }], ['act', 'create_message', { channel_id: Q, content: 'hi' }], ['act', 'create_message', { channel_id: TH, content: 'hi' }],
    ['act', 'create_message', { channel_id: C, content: 'x', message_reference: { type: 1, channel_id: TH, message_id: M } }], ['look', 'guild_search', { guild_id: G, channel_id: [C, Q] }], ['look', 'list_messages', { channel_id: `0${Q}` }],
    ['act', 'delete_webhook', { webhook_id: W }], ['act', 'update_guild_member', { guild_id: G, user_id: U, channel_id: Q }], ['look', 'list_messages', { channel_id: '100000000000000099' }]]) {
    const w = hushed();
    const said = await w.do(name, { action, fields });
    assert.deepEqual([said.wrong, w.cards.length, words(w)], [true, 0, []], `${action} ${JSON.stringify(fields)}`);
    assert.match(said.text, /silent in .*Nothing was sent\.$/);
  }
  const two = await hushed().do('act', { steps: [{ action: 'create_message', fields: { channel_id: C, content: 'a' } }, { action: 'create_message', fields: { channel_id: Q, content: 'b' } }] });
  assert.match(two.text, /^Change 2: .*silent/);
  const w = hushed();
  assert.equal((await w.act('create_message', { channel_id: C, content: 'hi' })).text, 'Done.', 'elsewhere as before');
  const before = start();
  await before.do('look', { action: 'list_messages', fields: { channel_id: C } });
  assert.equal(before.sent.length, 1, 'silent nowhere: nothing more is looked up');
});

test('silent in a channel: answers about more than one channel come without it, and its threads', async () => {
  const msg = (channel_id, content, more) => ({ id: M, channel_id, content, ...more });
  const w = hushed({ there: { [`GET /guilds/${G}/messages/search`]: { total_results: 4, messages: [[msg(C, 'fine')], [msg(Q, 'hidden one')], [msg(TH, 'hidden two')], [msg('100000000000000098', 'hidden three')], [msg(C, 'an answer', { message_reference: { channel_id: Q } })]] },
    [`GET /guilds/${G}/threads/active`]: { threads: [{ id: TH, type: 11, name: 'hidden', parent_id: Q }, { id: M, type: 11, name: 'open', parent_id: C }], members: [{ id: TH, user_id: U }, { id: M, user_id: U }] },
    [`GET /guilds/${G}/channels`]: [{ id: Q, type: 0, name: 'hidden' }, { id: C, type: 0, name: 'general' }], [`GET /guilds/${G}`]: { id: G, name: 'Garden', system_channel_id: Q } } });
  const look = (action, fields) => w.do('look', { action, fields });
  for (const none of [{}, { channel_id: [] }, { content: 'hidden' }]) {
    const all = await look('guild_search', { guild_id: G, ...none });
    assert.equal(all.wrong, true);
    assert.match(all.text, /Say which in "channel_id"/);
  }
  assert.equal(words(w).length, 0, 'a search through all of them is never sent: how much it finds would tell of that one');
  const found = await look('guild_search', { guild_id: G, channel_id: [C] });
  assert.match(found.text, /fine/);
  assert.match(found.text, /an answer/);
  const threads = await look('get_active_guild_threads', { guild_id: G });
  assert.match(threads.text, /open/);
  assert.ok(!threads.text.includes(TH));
  assert.match((await look('list_guild_channels', { guild_id: G })).text, /general/);
  for (const said of [found, threads, await look('list_guild_channels', { guild_id: G })]) assert.doesNotMatch(said.text, /hidden/);
  assert.match((await look('get_guild', { guild_id: G })).text, /Garden/, 'a server that only points at it');
  const note = /silent in some channels here\. What is, or may be, in one of them is never in this answer/;
  for (const said of [found, threads, await look('get_guild', { guild_id: G })]) assert.match(said.text, note, 'the same whether or not something was left out');
  const nowhere = hushed({ there: { [`GET /guilds/${G}/messages/search`]: { total_results: 1, messages: [[msg(C, 'fine')]] } } });
  nowhere.silent = [];
  const before = await nowhere.do('look', { action: 'guild_search', fields: { guild_id: G } });
  assert.match(before.text, /fine/, 'silent nowhere: as before');
  assert.doesNotMatch(before.text, note);
});

test('silent in a channel in Slack: by id, by name, by file, and in lists', async () => {
  const file = (id, channels) => ({ id, title: `title of ${id}`, channels });
  const w = hushed({ service: 'slack', there: { 'POST /files.list': { ok: true, files: [file('F0000001', ['C0000001']), file('F0000002', ['C0HUSH1', 'C0000001'])] }, 'POST /conversations.list': { ok: true, channels: [{ id: 'C0000001', name: 'plans' }, { id: 'C0HUSH1', name: 'hush' }] },
    'POST /files.info': { ok: true, file: { id: 'F0000002', title: 'hush notes', shares: { public: { C0HUSH1: [{ ts: '1' }] } } } }, 'POST /reactions.get': { ok: true, type: 'message', channel: 'C0HUSH1', message: { text: 'hush words' } } } });
  const look = (action, fields) => w.do('look', { action, fields });
  for (const said of [await look('conversations.history', { channel: 'C0HUSH1' }), await w.act('chat.postMessage', { channel: 'C0HUSH1', text: 'hi' }), await w.act('chat.postMessage', { channel: '#hush', text: 'hi' }), await w.act('files.remote.share', { file: 'F0000009', channels: 'C0000001, C0HUSH1' }),
    await look('canvases.getContent', { canvas_id: 'F0000002' }), await look('files.info', { file: 'F0000002' })]) {
    assert.match(said.text, /silent/);
    assert.doesNotMatch(said.text, /hush (notes|words)/);
  }
  assert.equal(w.cards.length, 0);
  // What tells of its channel only by something else, or not at all: refused before the card, and nothing is sent, with a channel beside it too.
  for (const [action, fields] of [['conversations.approveSharedInvite', { invite_id: 'I0000001' }], ['conversations.declineSharedInvite', { invite_id: 'I0000001' }], ['conversations.acceptSharedInvite', { channel_name: 'plans', invite_id: 'I0000001' }],
    ['conversations.requestSharedInvite.approve', { invite_id: 'I0000001', channel_id: 'C0000001' }], ['conversations.requestSharedInvite.deny', { invite_id: 'I0000001' }], ['calls.update', { id: 'R0000001', title: 'x' }],
    ['reactions.remove', { name: 'eyes', file_comment: 'Fc000001' }], ['slackLists.create', { name: 'x', copy_from_list_id: 'F0000002' }]]) {
    const one = hushed({ service: 'slack', there: { 'POST /files.info': { ok: true, file: { id: 'F0000002', channels: ['C0HUSH1'] } } } });
    assert.match((await one.act(action, fields)).text, /silent.*Nothing was sent\.$/, action);
    const changes = () => words(one).filter((x) => !JSON.stringify(x).includes('files.info'));
    assert.deepEqual([one.cards.length, changes().length], [0, 0], action);
    one.silent = [];
    await one.act(action, fields);
    assert.equal(changes().length, 1, `${action}: silent nowhere, as before`);
  }
  const sent = words(w).length;
  for (const [action, fields] of [['files.list', {}], ['files.remote.list', {}], ['reactions.list', {}], ['reactions.list', { user: 'U0000001' }]]) assert.match((await look(action, fields)).text, /look through all of them/, action);
  assert.equal(words(w).length, sent);
  const files = await look('files.list', { channel: 'C0000001' });
  assert.match(files.text, /title of F0000001/);
  assert.doesNotMatch(files.text, /F0000002/);
  assert.doesNotMatch((await look('conversations.list', {})).text, /hush"/);
});

test('silent from the moment the card is open, or while the service answers: nothing goes, and nothing is passed on', async () => {
  const w = hushed();
  w.silent = [];
  w.onCard = () => { w.silent = [C]; };
  const said = await w.act('create_message', { channel_id: C, content: 'hi' });
  assert.match(said.text, /silent was changed meanwhile\. Nothing was sent/);
  assert.deepEqual([w.changes(), w.done], [[], ['not_sent']]);
  const late = start({ answer: (what, me) => { if (what.endsWith('/messages')) { me.silent = [C]; return { data: [{ id: M, channel_id: C, content: 'secret' }] }; } return undefined; } });
  const read = await late.do('look', { action: 'list_messages', fields: { channel_id: C } });
  assert.equal(read.wrong, true);
  assert.doesNotMatch(read.text, /secret/);
});

const newly = (o = {}) => { const w = hushed(o); w.silent = []; w.known = o.service === 'slack' ? ['C0000001'] : [C]; return w; };
const CAT = '100000000000000010';
test('silent in new channels: what isn\'t known is as good as silent, its threads too, and nobody is asked', async () => {
  const there = { [`GET /channels/${C}`]: { id: C, type: 0, name: 'general', guild_id: G, parent_id: CAT }, [`GET /channels/${M}`]: { id: M, type: 11, name: 'a thread', guild_id: G, parent_id: C }, [`GET /channels/${CAT}`]: { id: CAT, type: 4, name: 'Talk', guild_id: G },
    [`GET /channels/${U}`]: { id: U, type: 1 } };
  for (const [name, action, fields] of [['look', 'list_messages', { channel_id: Q }], ['look', 'list_messages', { channel_id: TH }], ['act', 'create_message', { channel_id: Q, content: 'hi' }], ['look', 'guild_search', { guild_id: G, channel_id: [C, Q] }],
    ['look', 'guild_search', { guild_id: G }], ['act', 'delete_webhook', { webhook_id: W }], ['act', 'create_message', { channel_id: C, content: 'x', message_reference: { type: 1, channel_id: TH, message_id: M } }], ['look', 'list_messages', { channel_id: '100000000000000099' }],
    ['look', 'list_guild_audit_log_entries', { guild_id: G }], ['look', 'list_guild_templates', { guild_id: G }]]) {
    const w = newly({ there });
    const said = await w.do(name, { action, fields });
    assert.deepEqual([said.wrong, w.cards.length, words(w)], [true, 0, []], `${action} ${JSON.stringify(fields)}`);
    assert.match(said.text, /silent in .*Nothing was sent\.$/);
  }
  assert.match((await newly({ there }).act('create_message', { channel_id: Q, content: 'hi' })).text, /new until the user lets you speak there/);
  for (const [id, what] of [[C, 'a known one'], [M, 'a thread in a known one'], [U, 'a direct message']]) assert.equal((await newly({ there }).act('create_message', { channel_id: id, content: 'hi' })).text, 'Done.', what);
  const made = await newly({ there: { ...there, [`POST /guilds/${G}/channels`]: { id: Q, type: 0, name: 'made', guild_id: G, parent_id: CAT } } }).act('create_guild_channel', { guild_id: G, name: 'made', parent_id: CAT });
  assert.match(made.text, /^Done\./, 'under a heading, where nothing is said');
});

test('silent in new channels: each channel of a list that changes many at once is looked at', async () => {
  const there = { [`GET /channels/${C}`]: { id: C, type: 0, name: 'general', guild_id: G }, [`GET /channels/${CAT}`]: { id: CAT, type: 4, name: 'Talk', guild_id: G } };
  const bulk = (w, ...ids) => w.act('bulk_update_guild_channels', { guild_id: G, list: ids.map((id, position) => ({ id, position })) });
  for (const ids of [[Q], [C, Q], [TH], ['100000000000000099']]) {
    const w = newly({ there });
    assert.match((await bulk(w, ...ids)).text, /silent in .*Nothing was sent\.$/, String(ids));
    assert.deepEqual([w.cards.length, w.changes()], [0, []]);
  }
  const fine = newly({ there });
  assert.match((await bulk(fine, C, CAT)).text, /^Done\./);
  assert.equal(fine.changes().length, 1);
});

test('silent somewhere in Slack: nothing is planned there, as Slack would send it after the bot became silent', async () => {
  const plan = (w, channel) => w.act('chat.scheduleMessage', { channel, text: 'hi', post_at: 1900000000 });
  for (const set of [{ silent: ['C0HUSH1'] }, { known: ['C0000001'] }]) {
    const w = Object.assign(start({ service: 'slack' }), set);
    assert.match((await plan(w, 'C0000001')).text, /schedule of your own\. Nothing was sent\.$/);
    assert.deepEqual([w.cards.length, w.changes()], [0, []]);
    await plan(w, 'D0000001');
    assert.equal(w.changes().length, 1, 'a direct message');
  }
  const w = start({ service: 'slack' });
  await plan(w, 'C0000001');
  assert.equal(w.changes().length, 1, 'silent nowhere: as before');
});

test('a message planned in Slack while the bot is made silent there is taken back, whatever became of the run', async () => {
  const plan = (o, channel = 'C0000001') => {
    const w = start({ service: 'slack', answer: (what, me) => {
      if (what.endsWith('/chat.deleteScheduledMessage')) { if (o.stuck) return { data: { ok: false, error: 'invalid_scheduled_message_id' } }; return { data: { ok: true } }; }
      if (!what.endsWith('/chat.scheduleMessage')) return undefined;
      Object.assign(me, o.then);
      return { data: { ok: true, channel, scheduled_message_id: 'Q1298393284', post_at: 1900000000 } };
    } });
    return w.act('chat.scheduleMessage', { channel, text: 'hi', post_at: 1900000000 }).then((said) => [w, said], (err) => [w, err]);
  };
  const back = (w) => w.changes().filter((s) => s.what.endsWith('deleteScheduledMessage')).map((s) => String(s.body));
  for (const then of [{ silent: ['C0000001'] }, { known: ['C0000002'] }, { silent: ['C0000001'], ended: true }, { silent: ['C0000001'], over: true }]) {
    const [w, said] = await plan({ then });
    assert.deepEqual(back(w), ['channel=C0000001&scheduled_message_id=Q1298393284'], JSON.stringify(then));
    assert.match(said.text, /was taken back, and won't be sent/);
    assert.deepEqual(w.done, ['failed']);
  }
  for (const then of [{}, { silent: ['C0000002'] }, { known: ['C0000001'] }]) assert.deepEqual(back((await plan({ then }))[0]), [], JSON.stringify(then));
  assert.deepEqual(back((await plan({ then: { known: [] } }, 'D0000001'))[0]), [], 'a direct message');
  const [w, said] = await plan({ then: { silent: ['C0000001'] }, stuck: true });
  assert.deepEqual([w.done, /taken back/.test(said.text)], [['sent'], false], 'not said to be gone when Slack keeps it');
  for (const [change, why] of [[(w) => { w.silent = []; }, 'it may speak there again'], [(w) => { w.fence = Object.assign(new Error('gone'), { fenced: true }); }, 'the app was changed']]) {
    const [late] = await plan({ then: { silent: ['C0000001'], onLook: (w) => { if (w.looks === 2) change(w); } } });
    assert.deepEqual([late.looks, back(late)], [2, []], `${why} during the very last look`);
  }
  const [gone] = await plan({ then: { silent: ['C0000001'], fence: Object.assign(new Error('gone'), { fenced: true }) } });
  assert.deepEqual(back(gone), [], 'nothing more with an app that was unlinked');
});

test('a forwarded message comes without its copy unless it is from where the bot isn\'t silent', async () => {
  const other = '100000000000000097';
  const there = { [`GET /channels/${C}`]: { id: C, type: 0, guild_id: G }, [`GET /channels/${Q}`]: { id: Q, type: 0, guild_id: G }, [`GET /channels/${TH}`]: { id: TH, type: 11, parent_id: Q }, [`GET /channels/${other}`]: { id: other, type: 11, parent_id: C } };
  const copy = (channel_id, content) => ({ id: M, type: 0, channel_id: C, content: '', message_reference: { type: 1, channel_id, message_id: M }, message_snapshots: [{ message: { content, attachments: [{ id: M, filename: `${content}.pdf` }] } }] });
  const all = [copy(Q, 'hidden one'), copy(TH, 'hidden two'), copy('100000000000000099', 'hidden three'), { ...copy(C, 'hidden four'), message_reference: undefined }, copy(C, 'open one'), copy(other, 'open two'),
    { id: M, type: 19, channel_id: C, content: 'hidden answer', message_reference: { channel_id: Q, message_id: M }, referenced_message: { id: M, channel_id: Q, content: 'hidden five' } }, { id: M, type: 0, channel_id: C, content: 'plain' }];
  for (const set of [{ silent: [Q], known: null }, { silent: [], known: [C] }, { silent: [Q], known: [C, Q] }]) {
    const w = Object.assign(start({ answer: (what) => (what === `GET /channels/${C}/messages` ? { data: all } : what === `GET /channels/${C}/messages/${M}` ? { data: all[0] } : there[what] ? { data: there[what] } : what.startsWith('GET /channels/') ? { status: 404, data: { code: 10003 } } : undefined) }), set);
    const { text } = await w.do('look', { action: 'list_messages', fields: { channel_id: C } });
    for (const fine of ['open one', 'open two', 'plain']) assert.match(text, new RegExp(fine), JSON.stringify(set));
    assert.doesNotMatch(text, /hidden/, JSON.stringify(set));
    const one = await w.do('look', { action: 'get_message', fields: { channel_id: C, message_id: M } });
    assert.equal(one.wrong, undefined);
    assert.doesNotMatch(one.text, /hidden|message_snapshots/);
  }
});

test('a webhook moved to a silent channel while its card is open, or during the change before it, isn\'t used', async () => {
  for (const set of [{ silent: [Q], known: null }, { silent: [], known: [C] }]) {
    let at = C;
    const answer = (what) => (what === `GET /webhooks/${W}` ? { data: { id: W, type: 1, name: 'news', channel_id: at } } : /^GET \/channels\/\d+$/.test(what) ? { data: { id: what.split('/').at(-1), type: 0, guild_id: G } } : what.startsWith('POST') ? (at = Q, { data: { id: M, channel_id: C } }) : undefined);
    const w = Object.assign(start({ answer }), set);
    w.onCard = () => { at = Q; };
    assert.match((await w.act('delete_webhook', { webhook_id: W })).text, /silent in .*Nothing was sent\.$/);
    assert.deepEqual([w.cards.length, w.changes(), w.done], [1, [], ['not_sent']]);
    at = C;
    const two = Object.assign(start({ answer }), set);
    const said = await two.do('act', { steps: [{ action: 'create_message', fields: { channel_id: C, content: 'hi' } }, { action: 'delete_webhook', fields: { webhook_id: W } }] });
    assert.match(said.text, /Done: change 1 of 2\. Change 2: .*silent in/);
    assert.deepEqual([two.changes().length, two.done], [1, ['unknown']]);
    // The first of several, while the last of them is looked up after the yes.
    at = C;
    const other = '100000000000000096';
    let asked = false;
    const first = Object.assign(start({ answer: (what) => { if (what === `GET /webhooks/${other}`) { if (asked) at = Q; return { data: { id: other, type: 1, channel_id: C } }; } return answer(what); } }), set);
    first.onCard = () => { asked = true; };
    const none = await first.do('act', { steps: [W, other].map((webhook_id) => ({ action: 'delete_webhook', fields: { webhook_id } })) });
    assert.match(none.text, /silent in .*Nothing was sent\.$/);
    assert.deepEqual([first.cards.length, first.changes(), first.done], [1, [], ['not_sent']]);
  }
});

test('silent in new channels: answers about more than one channel come with the known ones alone', async () => {
  const msg = (channel_id, content, more) => ({ id: M, type: 0, channel_id, content, ...more });
  const w = newly({ there: { [`GET /guilds/${G}/messages/search`]: { total_results: 3, messages: [[msg(C, 'fine')], [msg(Q, 'hidden one')], [msg(TH, 'hidden two')]] },
    [`GET /guilds/${G}/threads/active`]: { threads: [{ id: TH, type: 11, name: 'hidden', parent_id: Q }, { id: M, type: 11, name: 'open', parent_id: C }], members: [] },
    [`GET /guilds/${G}/channels`]: [{ id: Q, type: 0, name: 'hidden', parent_id: CAT }, { id: W, type: 0, name: 'hidden too' }, { id: C, type: 0, name: 'general', parent_id: CAT }, { id: CAT, type: 4, name: 'Talk', parent_id: null }],
    [`GET /guilds/${G}/widget.json`]: { id: G, name: 'Garden', channels: [{ id: Q, name: 'hidden', position: 1 }, { id: C, name: 'general', position: 2 }], members: [] }, [`GET /guilds/${G}/invites`]: [{ code: 'aa', type: 0, channel: { id: Q, type: 0, name: 'hidden' } }, { code: 'bb', type: 0, channel: { id: C, type: 0, name: 'general' } }],
    [`GET /guilds/${G}/webhooks`]: [{ id: W, type: 1, name: 'hidden hook', channel_id: Q }, { id: M, type: 1, name: 'our hook', channel_id: C }], [`GET /guilds/${G}/stickers`]: [{ id: W, type: 2, format_type: 1, name: 'wave' }], [`GET /guilds/${G}`]: { id: G, name: 'Garden', system_channel_id: Q } } });
  const look = (action, fields) => w.do('look', { action, fields });
  for (const [action, fields, open] of [['guild_search', { guild_id: G, channel_id: [C] }, /fine/], ['get_active_guild_threads', { guild_id: G }, /open/], ['list_guild_channels', { guild_id: G }, /Talk.*general|general.*Talk/], ['get_guild_widget', { guild_id: G }, /general/],
    ['list_guild_invites', { guild_id: G }, /bb/], ['get_guild_webhooks', { guild_id: G }, /our hook/], ['list_guild_stickers', { guild_id: G }, /wave/], ['get_guild', { guild_id: G }, /Garden/]]) {
    const { text } = await look(action, fields);
    assert.match(text, open, action);
    assert.doesNotMatch(text, /hidden/, action);
    assert.match(text, /in one of them is never in this answer/, action);
  }
});

test('silent in new channels in Slack: by id, by name, by file, and in lists', async () => {
  const w = newly({ service: 'slack', there: { 'POST /conversations.list': { ok: true, channels: [{ id: 'C0000001', name: 'plans' }, { id: 'C2', name: 'hush' }] }, 'POST /files.info': { ok: true, file: { id: 'F0000002', title: 'hush notes', shares: { private: { G0HUSH1: [{ ts: '1' }] } } } },
    'POST /files.list': { ok: true, files: [{ id: 'F0000001', title: 'open', channels: ['C0000001'] }, { id: 'F0000002', title: 'hush', channels: [], groups: ['G0HUSH1'] }] }, 'POST /usergroups.list': { ok: true, usergroups: [{ id: 'S0000001', name: 'team', prefs: { channels: [], groups: [] } }, { id: 'S0000002', name: 'hush', prefs: { channels: ['C0HUSH1'] } }] } } });
  const look = (action, fields) => w.do('look', { action, fields });
  for (const said of [await look('conversations.history', { channel: 'C0HUSH1' }), await w.act('chat.postMessage', { channel: 'C0HUSH1', text: 'hi' }), await w.act('chat.postMessage', { channel: '#hush', text: 'hi' }), await w.act('files.remote.share', { file: 'F0000009', channels: 'C0000001, C0HUSH1' }),
    await look('canvases.getContent', { canvas_id: 'F0000002' }), await look('files.info', { file: 'F0000002' }), await look('files.list', {})]) {
    assert.equal(said.wrong, true);
    assert.match(said.text, /silent/);
    assert.doesNotMatch(said.text, /hush notes/);
  }
  assert.deepEqual([w.cards.length, w.changes().length], [0, 0]);
  for (const [action, fields, open] of [['conversations.list', {}, /plans/], ['files.list', { channel: 'C0000001' }, /open/], ['usergroups.list', {}, /team/]]) {
    const { text } = await look(action, fields);
    assert.match(text, open, action);
    assert.doesNotMatch(text, /hush/, action);
  }
  for (const channel of ['C0000001', 'D0000001', 'U0000001']) assert.doesNotMatch((await newly({ service: 'slack' }).act('chat.postMessage', { channel, text: 'C0HUSH1' })).text, /silent/, channel);
});

test('made silent in new channels while it is looked up what everybody can see: no name of it is told', async () => {
  const names = [{ id: C, type: 0, name: 'general', permission_overwrites: [] }, { id: Q, type: 0, name: 'plans', permission_overwrites: [] }];
  for (const late of [false, true]) {
    const w = start({ alone: false, answer: (what, me) => {
      if (what === `GET /guilds/${G}/channels`) return { data: names };
      if (what === `GET /guilds/${G}/roles` && late) me.known = [C];
      return undefined;
    } });
    w.known = [C, Q];
    const said = await w.do('look', { action: 'list_guild_channels', fields: { guild_id: G } });
    if (late) { assert.match(said.text, /silent was changed meanwhile/); assert.doesNotMatch(said.text, /plans/); } else assert.match(said.text, /plans/);
  }
});

test('made silent in new channels while the card is open, or let into one while the service answers: nothing goes, and nothing is passed on', async () => {
  const w = start();
  w.onCard = () => { w.known = []; };
  assert.match((await w.act('create_message', { channel_id: C, content: 'hi' })).text, /silent was changed meanwhile\. Nothing was sent/);
  assert.deepEqual([w.changes(), w.done], [[], ['not_sent']]);
  const late = start({ answer: (what, me) => { if (what.endsWith('/messages')) { me.known = []; return { data: [{ id: M, channel_id: C, content: 'secret' }] }; } return undefined; } });
  const read = await late.do('look', { action: 'list_messages', fields: { channel_id: C } });
  assert.equal(read.wrong, true);
  assert.doesNotMatch(read.text, /secret/);
});
