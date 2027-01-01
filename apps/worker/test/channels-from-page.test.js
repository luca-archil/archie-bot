// Asked on archie's own page: the channels of every account its owner has linked, looked up as that very person.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateUp } from '@archie/db';
import { isTheirs } from '@archie/web/access';
import { createDiscord } from '@archie/discord';
import { createSlack } from '@archie/slack';
import { createFakeDiscord } from '../../../packages/discord/src/fake-discord.js';
import { createFakeSlack } from '../../../packages/slack/src/fake-slack.js';
import { channelReader, linkedSources } from '../src/channels.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

/** An app: who is in which of its channels. asked: what it was asked, by whom. */
function app(name, channels, more = {}) {
  const asked = [];
  const mine = (to) => channels.filter((c) => c.who.includes(to.externalUserId));
  const surface = {
    name, asked, channels: async (to) => { asked.push(['list', to]); if (surface.down) throw surface.down; return { channels: mine(to).map((c) => ({ id: c.id, name: c.name, private: c.private, ...(c.place && { place: c.place }) })), more: false, lacks: surface.lacks ?? [] }; },
    stillReads: async (to, ids) => { asked.push(['still', to]); if (surface.down) throw surface.down; if (!ids.every((id) => mine(to).some((c) => c.id === id))) throw Object.assign(new Error('no'), { tell: `Not one you can read on ${name}.` }); },
    readChannel: async (to, id) => { await surface.stillReads(to, [id]); asked.push(['read', to]); return mine(to).find((c) => c.id === id).said ?? null; },
    ...more,
  };
  return surface;
}
const channel = (id, name, who, more = {}) => ({ id, name, private: false, who, ...more });

async function start({ slack, discord, own = {} } = {}) {
  const [sam, sue] = [`U${randomUUID().slice(0, 8)}`, `${Math.floor(Math.random() * 1e9) + 1e6}`];
  const [{ id: userId }] = (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows;
  const [{ id: botId }] = (await db.query("INSERT INTO bots (user_id, name, job, read_channels) VALUES ($1, 'scout', 'x', true) RETURNING id", [userId])).rows;
  for (const [surface, place, who] of [['web', '', userId], ['slack', 'T1', sam], ['discord', '', sue]]) await db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [userId, surface, place, who]);
  const surfaces = { slack: slack?.(sam), discord: discord?.(sue) };
  const worker = asService(db, 'worker');
  const rows = async (sql, params) => (await worker.query(sql, params)).rows;
  const w = { sam, sue, userId, botId, ...surfaces, refused: new Set(), held: true, logged: [] };
  const run = { user_id: userId, bot_id: botId };
  const reaches = async (id, to) => !w.refused.has(to.externalUserId) && isTheirs(worker, id, to);
  const surfaceOf = async (to) => (to.via ? own[to.via] : surfaces[to.surface]);
  const claim = { check: async () => { if (!w.held) throw new Error('claim lost'); } };
  w.open = async (more) => channelReader({ rows, surface: {}, run, to: { surface: 'web', channelId: userId, threadId: botId, externalUserId: userId, private: true }, claim, log: (err) => w.logged.push(err.message), others: () => linkedSources({ rows, surfaceOf, reaches, run, surface: {}, to: { surface: 'web' } }), ...more });
  /** Asked in their direct messages in one of the two, as the worker does it. */
  w.openIn = (name, more = {}) => {
    const to = { surface: name, workspaceId: name === 'slack' ? 'T1' : '', externalUserId: name === 'slack' ? sam : sue, channelId: 'D1', threadId: '1.1', private: true };
    return w.open({ surface: surfaces[name], to, others: () => linkedSources({ rows, surfaceOf, reaches, run, surface: surfaces[name], to }), ...more });
  };
  return w;
}
const slackApp = (more) => (sam) => app('slack', [channel('C1', 'launch', [sam], { said: 'we ship on friday' }), channel('G2', 'board', [sam], { private: true }), channel('C3', 'theirs', ['U9'])], { workspaceId: 'T1', ...more });
const discordApp = (sue) => app('discord', [channel('30001', 'plans', [sue], { place: 'Team', said: 'lunch at noon' })]);

test('it lists both services, private channels too, each asked as that account and never with a place on the page', async () => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  const reader = await w.open();
  assert.match(reader.note, /on Slack and Discord, also from here/);
  assert.ok(!/Others can read/.test(reader.note + reader.next({})));
  const list = await reader.look({ list: true, read: [] });
  assert.equal(list, 'Channels you and the user can both read:\n<<<\n- launch in Slack, id C1\n- board in Slack, id G2, private\n- plans in Team on Discord, id 30001\n>>>');
  const read = await reader.look({ list: false, read: ['C1', '30001', 'C3'] });
  assert.match(read, /in C1,[^]*we ship on friday[^]*in 30001,[^]*lunch at noon[^]*C3: Not one you can read/);
  await reader.still();
  for (const [s, who] of [[w.slack, w.sam], [w.discord, w.sue]]) for (const [, to] of s.asked) assert.deepEqual([to.externalUserId, to.private, 'channelId' in to], [who, true, false]);
});

for (const [what, lose] of [
  ['left a channel on Slack that was only listed', (w) => { w.slack.channels = async () => ({ channels: [{ id: 'C1' }], more: false, lacks: [] }); }],
  ['unlinked Discord', (w) => db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'discord'", [w.userId])],
  ['may not use archie from Slack any more', (w) => { w.refused.add(w.sam); }],
  ['switched reading off', (w) => db.query('UPDATE bots SET read_channels = false WHERE id = $1', [w.botId])],
  ['has a Discord that can not be asked', (w) => { w.discord.down = new Error('away'); }],
]) {
  test(`its owner ${what} after it was told: nothing made from it is sent`, async () => {
    const w = await start({ slack: slackApp(), discord: discordApp });
    const reader = await w.open();
    await reader.look({ list: true, read: [] });
    await reader.still();
    await lose(w);
    await assert.rejects(reader.still());
    reader.forget();
    await reader.still();
  });
}

test('access lost while the other service still answers is seen before the answer goes out', async () => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  const reader = await w.open();
  await reader.look({ list: true, read: [] });
  const { channels } = w.discord;
  w.discord.channels = async (...a) => { const got = await channels(...a); await new Promise((r) => { setTimeout(r, 30); }); w.refused.add(w.sam); return got; };
  await assert.rejects(reader.still(), /not their account/);
});

for (const [what, id, change] of [['removed or replaced', 'A8', (own) => { own.fence = async () => { throw new Error('this app was changed or removed'); }; }], ['kept out of channels', 'A9', (own) => { own.inChannels = async () => false; }]]) {
  test(`the bot's own app is ${what} while the other service still answers: seen before the answer goes out`, async () => {
    const own = {};
    const w = await start({ discord: discordApp, own });
    await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, status, channels) VALUES ($1, $2, $3, 'T1', 'UB', 'Scout', 3, 'ok', true)", [w.botId, w.userId, id]);
    const mine = app('slack', [channel('C1', 'launch', [w.sam])], { workspaceId: 'T1', fence: async () => {}, inChannels: async () => true });
    own[`slack:${id}`] = mine;
    const reader = await w.open();
    await reader.look({ list: true, read: [] });
    await reader.still();
    const { channels } = w.discord;
    w.discord.channels = async (...a) => { const got = await channels(...a); await new Promise((r) => { setTimeout(r, 30); }); change(mine); return got; };
    await assert.rejects(reader.still(), /changed or removed|may not be in channels/);
  });
}

test('a channel left while the other service still answers: a yes that has become old is asked for again', async () => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  const reader = await w.open({ fresh: 250 });
  await reader.look({ list: false, read: ['C1', '30001'] });
  await reader.still();
  const { stillReads } = w.slack;
  let first = true;
  w.discord.stillReads = async () => { if (first) { first = false; await new Promise((r) => { setTimeout(r, 400); }); w.slack.stillReads = async () => { throw new Error('left it'); }; } };
  await assert.rejects(reader.still(), /left it/);
  w.slack.stillReads = stillReads;
  await reader.still();
});

test('a channel left while the same service still looks at its others: that yes is old too', async () => {
  const w = await start({ slack: slackApp() });
  const reader = await w.open({ fresh: 250 });
  await reader.look({ list: false, read: ['C1', 'G2'] });
  let asks = 0;
  w.slack.stillReads = async () => {
    asks += 1;
    if (asks > 1) throw new Error('left the first');
    await new Promise((r) => { setTimeout(r, 400); }); // sure of C1 at once, and of G2 only now
  };
  await assert.rejects(reader.still(), /left the first/);
});

test('a channel left while the last checks of our own take long: that yes is old too', async () => {
  const own = {};
  const w = await start({ own });
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, status, channels) VALUES ($1, $2, 'A10', 'T1', 'UB', 'Scout', 3, 'ok', true)", [w.botId, w.userId]);
  const mine = app('slack', [channel('C1', 'launch', [w.sam])], { workspaceId: 'T1' });
  own['slack:A10'] = mine;
  const reader = await w.open({ fresh: 250 });
  await reader.look({ list: false, read: ['C1'] });
  await reader.still();
  let sure = false;
  mine.stillReads = async () => { if (sure) throw new Error('left it'); sure = true; };
  mine.fence = async () => { if (sure) await new Promise((r) => { setTimeout(r, 400); }); }; // only once Slack has said yes
  await assert.rejects(reader.still(), /left it/);
});

test('the time of day is set back while a service answers: a yes that has become old is still asked for again', async (t) => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  const reader = await w.open({ fresh: 250 });
  await reader.look({ list: false, read: ['C1', '30001'] });
  const { now } = Date;
  t.after(() => { Date.now = now; });
  let first = true;
  w.discord.stillReads = async () => {
    if (!first) return;
    first = false;
    await new Promise((r) => { setTimeout(r, 400); });
    Date.now = () => now() - 3_600_000;
    w.slack.stillReads = async () => { throw new Error('left it'); };
  };
  await assert.rejects(reader.still(), /left it/);
});

test('two services that are never sure at the same time: the answer is left out', async () => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  const reader = await w.open({ fresh: -1 });
  await reader.look({ list: false, read: ['C1', '30001'] });
  await assert.rejects(reader.still(), /too slowly/);
});

test('an account unlinked while its channel was read: the bot gets none of it', async () => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  const reader = await w.open();
  const { readChannel } = w.slack;
  w.slack.readChannel = async (...a) => { const got = await readChannel(...a); await db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.userId]); return got; };
  assert.ok(!(await reader.look({ list: false, read: ['C1'] })).includes('friday'));
});

test('one service that is away or lacks a permission is named and does not hide the other; a claim that is gone ends the run', async () => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  const reader = await w.open();
  w.slack.down = new Error('away');
  w.discord.lacks = ['Message Content'];
  const list = await reader.look({ list: true, read: [] });
  assert.match(list, /plans in Team on Discord[^]*\nSlack: That could not be read just now\.\nSome on Discord may be missing[^]*lacks Message Content/);
  assert.ok(!/There are no channels/.test(list));
  await reader.still(); // Slack told it nothing
  w.held = false;
  await assert.rejects(reader.look({ list: true, read: [] }), /claim lost/);
});

test('the bot\'s own apps are asked too: a channel both apps are in is listed once, and read where it can be', async () => {
  const own = {};
  const w = await start({ slack: slackApp(), own });
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, status, channels) VALUES ($1, $2, 'A7', 'T1', 'UB', 'Scout', 3, 'ok', true)", [w.botId, w.userId]);
  own['slack:A7'] = app('slack', [channel('C1', 'launch', [w.sam], { said: 'as the own app sees it' }), channel('C8', 'lab', [w.sam], { said: 'it works' })], { workspaceId: 'T1' });
  const reader = await w.open();
  const list = await reader.look({ list: true, read: [] });
  assert.deepEqual([list.match(/id C1/g).length, list.match(/id C8/g).length], [1, 1]);
  assert.deepEqual((({ via, gen, botId, userId }) => [via, gen, botId, userId])(own['slack:A7'].asked[0][1]), ['slack:A7', 3, w.botId, w.userId]);
  assert.match(await reader.look({ list: false, read: ['C8'] }), /it works/);
  assert.ok(!w.slack.asked.some(([what]) => what !== 'list'), 'the one it was listed for is asked first');
  // Not listed for anybody yet: whichever app can read it.
  assert.match(await (await w.open()).look({ list: false, read: ['C8'] }), /it works/);
  await db.query("UPDATE bot_slack_apps SET status = 'broken' WHERE bot_id = $1", [w.botId]);
  assert.ok(!(await (await w.open()).look({ list: true, read: [] })).includes('C8'));
});

for (const [asked, other, here, there] of [['slack', 'discord', 'C1', '30001'], ['discord', 'slack', '30001', 'C1']]) {
  test(`asked in a direct message in ${asked}: it finds the channels there and those in ${other}, each asked as their account in it`, async () => {
    const w = await start({ slack: slackApp(), discord: discordApp });
    const reader = await w.openIn(asked);
    assert.match(reader.note, /on (Slack and Discord|Discord and Slack), also from here/);
    assert.deepEqual([reader.elsewhere, reader.apart], [true, false]);
    assert.match(await reader.look({ list: false, read: [here] }), new RegExp(`in ${here},`));
    assert.equal(reader.apart, false, `nothing of ${other} yet`);
    const list = await reader.look({ list: true, read: [] });
    for (const line of ['launch in Slack, id C1', 'board in Slack, id G2, private', 'plans in Team on Discord, id 30001']) assert.ok(list.includes(`- ${line}`), line);
    assert.equal(reader.apart, true);
    assert.match(await reader.look({ list: false, read: [there] }), new RegExp(`in ${there},`));
    await reader.still();
    for (const [, to] of w[asked].asked) assert.equal(to.channelId, 'D1');
    for (const [, to] of w[other].asked) assert.deepEqual([to.externalUserId, to.private, 'channelId' in to], [other === 'slack' ? w.sam : w.sue, true, false]);
    w.refused.add(asked === 'slack' ? w.sam : w.sue);
    await assert.rejects(reader.still(), /not their account/, 'where it is asked counts too');
  });
}

test('asked in a direct message: only the other service is away, so it says which and still reads here; with none linked nothing is different from before', async () => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  w.discord.down = new Error('away');
  const reader = await w.openIn('slack');
  assert.match(await reader.look({ list: true, read: [] }), /launch in Slack[^]*Discord: That could not be read just now/);
  await reader.look({ list: false, read: ['C1'] });
  await reader.still();
  assert.equal(reader.apart, false, 'it was told of nothing there');
  await db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'discord'", [w.userId]);
  const alone = await w.openIn('slack');
  assert.ok(!alone.note.includes('also from here'));
  assert.equal(alone.elsewhere, false);
  assert.match(await alone.look({ list: true, read: [] }), /- launch, id C1/);
});

test('no source: an account of another workspace, one that may not use archie, and a bot that may not read', async () => {
  const elsewhere = await start({ slack: slackApp({ workspaceId: 'T2' }) });
  assert.equal(await elsewhere.open(), null);
  const w = await start({ slack: slackApp() });
  w.refused.add(w.sam);
  assert.equal(await w.open(), null);
  w.refused.clear();
  await db.query('UPDATE bots SET read_channels = false WHERE id = $1', [w.botId]);
  assert.equal(await w.open(), null);
  assert.equal(w.slack.asked.length, 0);
});

test('a service with very many channels leaves room for the other, and only what was listed is asked again', async () => {
  const w = await start({ slack: (sam) => app('slack', Array.from({ length: 2000 }, (_, i) => channel(`C${1000 + i}`, `room-${i}`, [sam])), { workspaceId: 'T1' }), discord: discordApp });
  const reader = await w.open();
  const list = await reader.look({ list: true, read: [] });
  assert.match(list, /plans in Team on Discord[^]*There are more than these\./);
  assert.ok(list.length < 14_000 && !list.includes('id C2999'));
  const { channels } = w.slack;
  w.slack.channels = async (...a) => { const got = await channels(...a); return { ...got, channels: got.channels.filter((c) => c.id !== 'C2999') }; };
  await reader.still();
});

test('a channel the bot is silent in is neither listed nor read, also when it becomes that while it is read', async () => {
  const w = await start({ slack: slackApp(), discord: discordApp });
  const silence = (id, surface = 'slack') => db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, $2, $3, 'x')", [w.botId, surface, id]);
  await silence('30001');
  assert.match(await (await w.open()).look({ list: true, read: [] }), /plans/, 'the same number on the other service is another channel');
  await silence('C1');
  const list = await (await w.open()).look({ list: true, read: [] });
  assert.doesNotMatch(list, /launch/);
  assert.match(list, /board[^]*plans/);
  const named = await (await w.open()).look({ list: false, read: ['C1', '30001'] });
  assert.doesNotMatch(named, /friday/);
  assert.match(named, /lunch at noon/);
  const read = w.discord.readChannel;
  w.discord.readChannel = async (...a) => { const got = await read(...a); await silence('30001', 'discord'); return got; };
  assert.doesNotMatch(await (await w.open()).look({ list: false, read: ['30001'] }), /lunch/);
});

/** The real Slack and Discord code over a made-up service with one channel both are in. before(path): awaited ahead of every request. */
const services = {
  slack(before) {
    const fake = createFakeSlack({ scopes: ['channels:read', 'groups:read', 'channels:history', 'groups:history', 'users:read'] });
    fake.rooms = { ...fake.rooms, C2: { name: 'launch' } };
    fake.members = { C2: ['UBOT', 'U7'] };
    fake.said.push({ channel: 'C2', ts: '1700000001.000100', user: 'U7', text: 'we ship on friday' });
    return { id: 'C2', lookup: /users\.conversations/, history: /conversations\.history/, to: { surface: 'slack', channelId: 'DU7', threadId: '9.9', externalUserId: 'U7' },
      slow: () => new Response('{"ok":false}', { status: 429, headers: { 'retry-after': '0' } }), surface: createSlack({ ...fake, fetch: async (url, o) => await before(String(url)) ?? fake.fetch(url, o) }) };
  },
  discord(before) {
    const fake = createFakeDiscord({ appId: '321' });
    fake.flags = 1 << 19;
    const self = fake.self ?? '200';
    fake.guilds.set('400', { id: '400', name: 'Team', owner_id: '99', roles: [{ id: '400', permissions: String((1n << 10n) | (1n << 16n)) }], members: { [self]: [], 1: [] } });
    fake.channels.set('300', { id: '300', guild_id: '400', type: 0, name: 'plans', permission_overwrites: [] });
    fake.channels.set('771', { id: '771', type: 1, recipients: [{ id: '1' }] });
    fake.history.set('300', [{ id: '20', type: 0, author: { id: '1', username: 'sue' }, content: 'we ship on friday', mentions: [] }]);
    return { id: '300', lookup: /\/members\//, history: /\/messages\?/, to: { surface: 'discord', channelId: '771', threadId: '771', externalUserId: '1' },
      slow: () => Response.json({ message: 'slow down', retry_after: 0, global: false }, { status: 429 }), surface: createDiscord({ ...fake, fetch: async (url, o) => await before(String(url)) ?? fake.fetch(url, o) }) };
  },
};
for (const [name, service] of Object.entries(services)) {
  for (const when of ['never', 'while it is looked up who is in it', 'while the service has it wait']) {
    test(`${name}: a channel made silent ${when}: ${when === 'never' ? 'it is read' : 'its messages are not asked for after that'}`, async () => {
      const w = await start();
      let [silent, asked, after] = [false, 0, 0];
      const silence = async () => { if (!silent) await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, $2, $3, 'x')", [w.botId, name, s.id]); silent = true; };
      const s = service(async (url) => {
        if (when.includes('looked up') && s.lookup.test(url)) await silence();
        if (!s.history.test(url)) return undefined;
        asked++;
        if (silent) after++;
        if (!when.includes('wait') || silent) return undefined;
        await silence();
        return s.slow();
      });
      const read = await (await w.open({ surface: s.surface, to: s.to, others: undefined })).look({ list: false, read: [s.id] });
      assert.equal(after, 0);
      assert.equal(asked, when.includes('looked up') ? 0 : 1);
      if (when === 'never') assert.match(read, /we ship on friday/);
      else { assert.match(read, /The user made you silent in that channel/); assert.doesNotMatch(read, /friday/); }
    });
  }
}
