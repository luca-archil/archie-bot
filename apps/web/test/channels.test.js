// The Channels window of a bot with its own app: what it lists, and who may choose what it does where.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { migrateUp } from '@archie/db';
import { createDiscord, tokenName } from '@archie/discord';
import { createSlack, ownTokenName } from '@archie/slack';
import { createTriggerStore } from '@archie/triggers';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';
import { createFakeDiscord } from '../../../packages/discord/src/fake-discord.js';
import { createFakeSlack } from '../../../packages/slack/src/fake-slack.js';
import { openSession } from '../src/access.js';
import { createOwnChannels } from '../src/own-channels.js';
import { createWeb } from '../src/server.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

let n = 100;
/** Sam, whose bot has its own app on both: in Slack both are in #launch and the private #board, the app alone in #secret, and Sam alone in #sams. */
async function start(t, { lookMs, within = async () => {} } = {}) {
  for (const table of ['bot_discord_apps', 'bot_slack_apps']) await db.query(`DELETE FROM ${table}`); // the made-up services always have the same bot user
  const [team, slackApp, discordApp] = [`T${++n}`, `A${n}`, `${n}000`];
  const one = async (sql, args) => (await db.query(sql, args)).rows[0].id;
  const person = async (slackId, discordId) => {
    const id = await one('INSERT INTO users DEFAULT VALUES RETURNING id');
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', $2, $3), ($1, 'discord', '', $4)", [id, team, slackId, discordId]);
    return id;
  };
  const [sam, kim] = [await person('U7', `${n}1`), await person('U8', `${n}2`)];
  const bot = await one("INSERT INTO bots (user_id, name, ready_at) VALUES ($1, 'scout', now()) RETURNING id", [sam]);
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, $3, $4, 'UBOT', 'App', 7, true)", [bot, sam, slackApp, team]);
  const discord = createFakeDiscord({ appId: discordApp });
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $4, 'App', 8)", [bot, sam, discordApp, discord.self]);
  const slack = createFakeSlack({ scopes: ['channels:read', 'groups:read'] });
  slack.rooms = { C2: { name: 'launch' }, G3: { name: 'board', is_private: true }, G4: { name: 'secret', is_private: true }, C5: { name: 'sams' } };
  slack.members = { C2: ['UBOT', 'U7'], G3: ['UBOT', 'U7'], G4: ['UBOT', 'U8'], C5: ['U7'] };
  const sees = String((1n << 10n) | (1n << 16n));
  discord.guilds.set('400', { id: '400', name: 'Team', owner_id: '99', roles: [{ id: '400', permissions: sees }], members: { [discord.self]: [], [`${n}1`]: [] } });
  discord.channels.set('300', { id: '300', guild_id: '400', type: 0, name: 'plans', permission_overwrites: [] });
  discord.channels.set('301', { id: '301', guild_id: '400', type: 0, name: 'hidden', permission_overwrites: [{ id: `${n}1`, type: 1, allow: '0', deny: sees }] });
  const kept = new Map([[ownTokenName({ userId: sam, botId: bot, appId: slackApp, gen: 7 }), JSON.stringify({ bot: slack.botToken ?? 'xoxb-1', app: 'xapp-1' })],
    [tokenName({ userId: sam, botId: bot, appId: discordApp, gen: 8 }), discord.botToken]]);
  const w = { sam, kim, bot, slack, discord, team, refused: new Set(), logged: [], before: async () => {}, asked: 0 };
  const through = (fake) => async (url, o) => { w.asked++; await w.before(String(url)); return fake.fetch(url, o); };
  const as = asService(db, 'web');
  const web = { ...as, transaction: (run) => as.transaction((tx) => run({ query: async (sql, args) => { await within(sql, w); return tx.query(sql, args); } })) };
  w.own = createOwnChannels({ db: web, vault: { get: async (name) => kept.get(name) ?? null }, allowed: async ({ surface, externalUserId }) => !w.refused.has(`${surface}:${externalUserId}`), log: (...a) => w.logged.push(a),
    slack: (o) => createSlack({ ...o, fetch: through(slack) }), discord: (o) => createDiscord({ ...o, fetch: through(discord) }), ...(lookMs ? { lookMs } : {}) });
  /** Another Slack app in place of the first, with a token that works. */
  w.replaceSlackApp = async () => {
    kept.set(ownTokenName({ userId: sam, botId: bot, appId: slackApp, gen: 9 }), [...kept.values()][0]);
    await db.query('UPDATE bot_slack_apps SET version = 9 WHERE bot_id = $1', [bot]);
  };
  w.list = async (o) => Object.fromEntries((await w.own.list(sam, bot, o)).services.map((s) => [s.service, s]));
  w.rows = async () => (await db.query('SELECT surface, channel_id, name FROM quiet_channels WHERE bot_id = $1 ORDER BY channel_id', [bot])).rows.map((r) => `${r.surface} ${r.channel_id} ${r.name}`);
  w.limits = async () => (await db.query('SELECT surface, channel_id, only_for, name FROM channel_limits WHERE bot_id = $1 ORDER BY channel_id', [bot])).rows.map((r) => `${r.surface} ${r.channel_id} ${r.only_for} ${r.name}`);
  /** A channel's mark as the page has it now, whatever a test does to what comes after. */
  w.markOf = async (service, channel) => {
    const { before } = w;
    w.before = async () => {};
    try { return (await w.list())[service]?.channels.find((c) => c.id === channel)?.mark ?? ''; } finally { w.before = before; }
  };
  w.choose = async (service, channel, choice, o, mark) => w.own.choose(sam, { id: bot, service, channel, choice, mark: mark ?? await w.markOf(service, channel) }, o);
  w.silent = (service, channel, silent = true, o) => w.choose(service, channel, silent ? 'silent' : 'usual', o);
  return w;
}
/** As it is told, but for the marks: those are random letters, so any short id could be in one. */
const told = (x) => JSON.stringify(x, (key, value) => (['mark', 'listed'].includes(key) && /^[\w-]{43}$/.test(value) ? undefined : value));
const ids = (s) => s.channels.map((c) => c.id).sort();

test('it lists the channels its owner and the app are both in, and no other, not even by name', async (t) => {
  const w = await start(t);
  const { slack, discord } = await w.list();
  assert.deepEqual(w.logged, []);
  assert.deepEqual([slack.state, discord.state], ['ok', 'ok']);
  const { mark: its, ...board } = slack.channels.find((c) => c.id === 'G3');
  assert.match(its, /^[\w-]{43}$/);
  assert.deepEqual(board, { id: 'G3', name: 'board', private: true, silent: false });
  assert.deepEqual([ids(slack), ids(discord)], [['C2', 'G3'], ['300']]);
  assert.equal(discord.channels[0].place, 'Team');
  assert.ok(!/secret|sams|:"hidden|301/.test(told([slack, discord])));
});

test('silent is saved with the name the service gives, shown as such, and taken back', async (t) => {
  const w = await start(t);
  await w.silent('slack', 'C2');
  await w.silent('slack', 'C2');
  await w.silent('discord', '300');
  assert.deepEqual(await w.rows(), ['discord 300 plans', 'slack C2 launch']);
  const { slack, discord } = await w.list();
  assert.deepEqual([slack, discord].map((s) => s.channels.filter((c) => c.silent).map((c) => c.id)), [['C2'], ['300']]);
  await w.silent('slack', 'C2', false);
  assert.deepEqual(await w.rows(), ['discord 300 plans']);
});

test('a channel it is silent in that can not be seen any more is only counted, and let go without being named', async (t) => {
  const w = await start(t);
  const marked = async (service = 'slack') => (await w.list())[service].mark;
  const forget = (service, mark, o) => w.own.forget(w.sam, { id: w.bot, service, mark }, o);
  await w.silent('slack', 'C2');
  await w.silent('slack', 'G3');
  await w.silent('discord', '300');
  w.slack.members.C2 = ['UBOT'];
  const told = await w.list();
  assert.deepEqual([ids(told.slack), told.slack.hidden, told.discord.hidden, told.discord.mark], [['G3'], 1, 0, undefined]);
  const { mark } = told.slack;
  const unnamed = async () => assert.doesNotMatch(JSON.stringify(await w.list(), (key, value) => (['mark', 'listed'].includes(key) && /^[\w-]{43}$/.test(value) ? undefined : value)), /launch|C2/); // but for the marks: those are random letters, so they can be C2 too
  await unnamed();
  await assert.rejects(w.silent('slack', 'C2', false), { code: 'no_such_channel' });
  for (const bad of [1, null, undefined]) await assert.rejects(forget('slack', bad), { code: 'bad_request' });
  await assert.rejects(forget('slack', ''), { code: 'channels_changed' });
  await assert.rejects(forget('discord', mark), { code: 'channels_changed' });
  Object.assign(w.slack.members, { C2: ['UBOT', 'U7'], G3: ['UBOT'] });
  const swapped = (await w.list()).slack;
  assert.deepEqual([ids(swapped), swapped.hidden], [['C2'], 1]);
  await assert.rejects(forget('slack', mark), { code: 'channels_changed' }, 'as many as were counted, but another one');
  Object.assign(w.slack.members, { C2: ['UBOT'], G3: ['UBOT', 'U7'] });
  assert.equal((await w.rows()).length, 3);
  await assert.rejects(w.own.forget(w.kim, { id: w.bot, service: 'slack', mark }), { code: 'no_such_bot' });
  await assert.rejects(forget('slack', mark, { claim: async () => { throw Object.assign(new Error('over'), { code: 'signed_out' }); } }), { code: 'signed_out' });
  w.before = async () => { throw new Error('away'); };
  const away = (await w.list()).slack;
  assert.deepEqual([away.state, away.hidden], ['failed', 2]);
  await unnamed();
  await assert.rejects(forget('slack', away.mark), { code: 'channels_changed' }, 'nothing is let go while the service can not be asked');
  w.before = async () => {};
  assert.equal((await w.rows()).length, 3);
  await forget('slack', mark);
  assert.deepEqual(await w.rows(), ['discord 300 plans', 'slack G3 board'], 'what is on the list stays as it is');
  await db.query("UPDATE bot_slack_apps SET status = 'broken' WHERE bot_id = $1", [w.bot]);
  const { slack } = await w.list();
  assert.deepEqual([slack.state, slack.channels, slack.hidden], ['none', [], 1]);
  await forget('slack', await marked());
  assert.deepEqual(await w.rows(), ['discord 300 plans']);
});

test('what was asked with an account counts only while that account is theirs and allowed, and only while the app is the same', async (t) => {
  // Each happens while Discord is still being asked, when Slack has answered already, or as the change itself is about to be saved.
  for (const [what, lose, state] of [
    ['unlinked', (w) => db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.sam]), 'account'],
    ['somebody else’s', async (w) => {
      await db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.kim]);
      await db.query("UPDATE identities SET user_id = $2 WHERE user_id = $1 AND surface = 'slack'", [w.sam, w.kim]);
    }, 'account'],
    ['not allowed', async (w) => { w.refused.add('slack:U7'); }, 'account'],
    ['channels off', (w) => db.query('UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1', [w.bot]), 'dm'],
    ['another app', (w) => db.query('UPDATE bot_slack_apps SET version = 70 WHERE bot_id = $1', [w.bot]), 'failed'],
  ]) {
    const w = await start(t);
    let slackDone;
    const answered = new Promise((resolve) => { slackDone = resolve; });
    let lost = false;
    let quiet;
    w.before = async (url) => {
      if (/slack/.test(url)) { clearTimeout(quiet); quiet = setTimeout(slackDone, 60); return; }
      if (lost) return;
      await answered;
      if (!lost) { lost = true; await lose(w); }
    };
    const { slack, discord } = await w.list();
    assert.ok(lost);
    assert.deepEqual([slack.state, slack.channels, discord.state], [state, [], 'ok'], what);

    for (const silent of [true, false]) {
      const v = await start(t);
      if (!silent) await v.silent('slack', 'C2');
      const was = await v.rows();
      let gone = false;
      let calls = 0;
      v.before = async (url) => { if (/slack/.test(url) && ++calls && !gone && /conversations/.test(url)) { gone = true; await lose(v); } };
      await assert.rejects(v.silent('slack', 'C2', silent), { code: 'no_such_channel' }, what);
      assert.ok(gone);
      assert.deepEqual(await v.rows(), was, what);
    }
  }
});

test('only a channel on the list can be made silent, and only by its owner', async (t) => {
  const w = await start(t);
  for (const [service, id] of [['slack', 'G4'], ['slack', 'C5'], ['slack', 'C99'], ['discord', '301'], ['discord', 'C2']]) await assert.rejects(w.silent(service, id), { code: 'no_such_channel' });
  for (const bad of [{ service: 'web' }, { channel: 'c 2' }, { channel: ['C2'] }, { choice: 'all' }, { choice: undefined }, { mark: undefined }, { mark: 7 }]) await assert.rejects(w.own.choose(w.sam, { id: w.bot, service: 'slack', channel: 'C2', choice: 'silent', mark: '', ...bad }), { code: 'bad_request' });
  const asked = w.asked;
  for (const choice of ['silent', 'owner', 'mentions', 'usual']) await assert.rejects(w.own.choose(w.kim, { id: w.bot, service: 'slack', channel: 'C2', choice, mark: '' }), { code: 'no_such_bot' });
  for (const id of [w.bot, 'x', undefined, "' OR 1=1"]) await assert.rejects(w.own.list(w.kim, id), { code: 'no_such_bot' });
  assert.equal(w.asked, asked, 'nothing is asked for somebody else');
  assert.deepEqual(await w.rows(), []);
});

test('each service says why it has no list, and the other still has its own', async (t) => {
  const w = await start(t);
  const state = async () => { const { slack, discord } = await w.list(); return [slack.state, discord.state, slack.channels.length, discord.channels.length]; };
  await db.query('UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1', [w.bot]);
  assert.deepEqual(await state(), ['dm', 'ok', 0, 1]);
  await db.query('UPDATE bot_slack_apps SET channels = true WHERE bot_id = $1', [w.bot]);
  w.refused.add('slack:U7');
  assert.deepEqual(await state(), ['account', 'ok', 0, 1]);
  w.refused.clear();
  await db.query("UPDATE identities SET workspace_id = 'T0' WHERE user_id = $1 AND surface = 'slack'", [w.sam]);
  assert.deepEqual(await state(), ['account', 'ok', 0, 1], 'the same id in another workspace is somebody else');
  await db.query("UPDATE identities SET workspace_id = $2 WHERE user_id = $1 AND surface = 'slack'", [w.sam, w.team]);
  w.before = async (url) => { if (/discord/.test(url)) throw new Error('away'); };
  assert.deepEqual(await state(), ['ok', 'failed', 2, 0]);
  w.before = async () => {};
  w.slack.scopes.splice(w.slack.scopes.indexOf('groups:read'), 1);
  const { slack } = await w.list();
  assert.deepEqual([slack.state, slack.lacks, ids(slack)], ['ok', ['groups:read'], ['C2']]);
});

test('a service that takes too long is given up on, and is asked nothing more once its late answer comes', async (t) => {
  for (const [service, other] of [['slack', 'discord'], ['discord', 'slack']]) {
    const w = await start(t, { lookMs: 400 });
    let go;
    const held = new Promise((resolve) => { go = resolve; });
    let asked = 0;
    w.before = async (url) => { if (url.includes(service)) { asked++; await held; } };
    const got = await w.list();
    assert.deepEqual([got[service].state, got[other].state], ['failed', 'ok']);
    const then = asked;
    assert.ok(then > 0);
    go();
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(asked, then, service);
  }
});

test('an app that is changed, a bot that is deleted or a session that ends while the service is asked: nothing is told or saved', async (t) => {
  for (const [what, lose, code] of [
    ['app', (w) => db.query('UPDATE bot_slack_apps SET version = 70 WHERE bot_id = $1', [w.bot]), 'no_such_channel'],
    ['bot', (w) => db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.bot]), 'no_such_bot'],
  ]) {
    const w = await start(t);
    let done = false;
    w.before = async () => { if (!done) { done = true; await lose(w); } };
    await assert.rejects(w.silent('slack', 'C2'), (err) => err.code === 'no_such_channel' || err.code === code, what);
    assert.deepEqual(await w.rows(), [], what);
    if (what === 'bot') await assert.rejects(w.list(), { code });
  }
  const w = await start(t);
  const claim = async () => { throw Object.assign(new Error('over'), { code: 'signed_out' }); };
  await assert.rejects(w.list({ claim }), { code: 'signed_out' });
  await assert.rejects(w.silent('slack', 'C2', true, { claim }), { code: 'signed_out' });
  assert.deepEqual(await w.rows(), []);
  await w.silent('slack', 'C2');
  await assert.rejects(w.silent('slack', 'C2', false, { claim }), { code: 'signed_out' });
  assert.deepEqual(await w.rows(), ['slack C2 launch'], 'a yes of somebody who signed out widens nothing');
});

test('what the bot planned in Slack for where it is silent is counted once it is silent, and cancelled only as counted', async (t) => {
  const w = await start(t);
  const m = (id, channel_id, more) => ({ id, channel_id, ...more });
  const left = () => w.slack.planned.map((p) => p.id);
  const unplan = (mark, o) => w.own.unplan(w.sam, { id: w.bot, mark }, o);
  w.slack.planned = [m('Q1', 'C2'), m('Q2', 'G3'), m('Q3', 'D7'), m('Q4', 'G4')];
  assert.equal((await w.list()).slack.planned, undefined, 'silent nowhere');
  assert.ok(!w.slack.calls.some(([method]) => /scheduled/i.test(method)), 'nor is Slack asked');
  let late = true;
  w.before = async (url) => { if (late && /scheduledMessages/.test(url)) { late = false; assert.equal((await w.rows()).length, 1, 'looked for once it is saved'); w.slack.planned.push(m('Q5', 'C2')); } };
  const { planned } = await w.silent('slack', 'C2');
  assert.deepEqual([planned.count, planned.more], [2, false]);
  assert.deepEqual((await w.list()).slack.planned, planned);
  assert.ok(!/Q1|C2/.test(JSON.stringify(planned.mark === undefined ? {} : { ...planned, mark: '' })));
  w.slack.planned.push(m('Q6', 'C2'));
  await assert.rejects(unplan(planned.mark), { code: 'planned_changed' }, 'one more than was counted');
  const { mark } = (await w.list()).slack.planned;
  for (const bad of [null, 1]) await assert.rejects(unplan(bad), { code: 'bad_request' });
  await assert.rejects(w.own.unplan(w.kim, { id: w.bot, mark }), { code: 'no_such_bot' });
  await assert.rejects(unplan(mark, { claim: async () => { throw Object.assign(new Error('over'), { code: 'signed_out' }); } }), { code: 'signed_out' });
  assert.deepEqual(left(), ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6']);
  w.slack.planned[0].stuck = true;
  const some = await unplan(mark);
  assert.deepEqual([some.cancelled, some.of, some.planned.count], [2, 3, 1], 'one that is about to go out');
  assert.deepEqual(left(), ['Q1', 'Q2', 'Q3', 'Q4']);
  delete w.slack.planned[0].stuck;
  assert.deepEqual(await unplan((await w.list()).slack.planned.mark), { cancelled: 1, of: 1 });
  assert.deepEqual(left(), ['Q2', 'Q3', 'Q4']);
  await db.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'slack', ARRAY['C2', 'G3'])", [w.bot]);
  const fresh = (await w.list()).slack.planned;
  assert.equal(fresh.count, 1, 'silent in new channels: the one its owner does not see either, by number only');
  w.slack.planned.push(...Array.from({ length: 600 }, (_, i) => m(`Q9${i}`, 'C2')));
  assert.deepEqual([(await w.list()).slack.planned.count, (await w.list()).slack.planned.more], [498, true]);
});

test('planned messages: who asked, the app and the silence are looked at again before each one is cancelled, and only what Slack confirms counts', async (t) => {
  const w = await start(t);
  const over = () => Object.assign(new Error('over'), { code: 'signed_out' });
  let signedOut = false;
  const claim = async () => { if (signedOut) throw over(); };
  const again = async () => { signedOut = false; w.before = async () => {}; w.slack.planned = ['Q1', 'Q2', 'Q3'].map((id) => ({ id, channel_id: 'C2' })); await w.silent('slack', 'C2'); return (await w.list()).slack.planned.mark; };
  const unplan = (mark) => w.own.unplan(w.sam, { id: w.bot, mark }, { claim });
  const during = (run) => { let n = 0; w.before = async (url) => { if (/deleteScheduled/.test(url) && (n += 1) === 1) await run(); }; };
  const left = () => w.slack.planned.map((m) => m.id);
  let mark = await again();
  during(() => db.query('DELETE FROM quiet_channels'));
  assert.deepEqual(await unplan(mark), { cancelled: 1, of: 3 }, 'it may speak there again');
  assert.deepEqual(left(), ['Q2', 'Q3']);
  mark = await again();
  during(() => { signedOut = true; });
  await assert.rejects(unplan(mark), { code: 'signed_out' });
  assert.deepEqual(left(), ['Q2', 'Q3']);
  mark = await again();
  during(() => { w.slack.planned = []; });
  assert.deepEqual(await unplan(mark), { cancelled: 0, of: 3 }, 'all sent meanwhile: nothing is left, and nothing was cancelled');
  w.before = async () => {};
  w.slack.planned = [{ id: 'Q1', channel_id: 'C2' }, { id: 'Q2', channel_id: 'C9' }];
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C9', 'old')", [w.bot]);
  assert.equal((await w.silent('slack', 'C2', false)).planned.count, 1, 'what is left is told when it may speak again, too');
  const after = await w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: (await w.list()).slack.mark });
  assert.deepEqual([after.planned, after.now.hidden, after.now.mark], [undefined, 0, undefined], 'and when it may in those not listed');
  mark = await again();
  during(() => db.query('UPDATE bot_slack_apps SET version = version + 1 WHERE bot_id = $1', [w.bot]));
  assert.equal((await unplan(mark)).cancelled, 1);
  assert.deepEqual(left(), ['Q2', 'Q3'], 'nothing more with an app that was changed');
});

test('planned messages: signing out while Slack is asked tells nothing', async (t) => {
  const w = await start(t);
  w.slack.planned = [{ id: 'Q1', channel_id: 'C2' }];
  let out = false;
  const mark = await w.markOf('slack', 'C2');
  w.before = async (url) => { if (/scheduledMessages/.test(url)) out = true; };
  await assert.rejects(w.own.choose(w.sam, { id: w.bot, service: 'slack', channel: 'C2', choice: 'silent', mark }, { claim: async () => { if (out) throw Object.assign(new Error('over'), { code: 'signed_out' }); } }), { code: 'signed_out' });
});

test('planned messages: a number for an id as in Slack\'s docs works, and what was not looked through is said', async (t) => {
  const w = await start(t);
  w.slack.planned = [{ id: 'Q1298393284', listedAs: 1298393284, channel_id: 'C2' }];
  const { planned } = await w.silent('slack', 'C2');
  assert.deepEqual([planned.count, planned.more], [1, false]);
  assert.deepEqual(await w.own.unplan(w.sam, { id: w.bot, mark: planned.mark }), { cancelled: 1, of: 1 });
  assert.deepEqual(w.slack.planned, []);
  w.slack.planned = [{ id: 'Q1', listedAs: { odd: true }, channel_id: 'C2' }];
  assert.deepEqual((await w.list()).slack.planned, { count: 0, more: true }, 'an id that can not be read');
  w.slack.planned = [...Array.from({ length: 500 }, (_, i) => ({ id: `Q${i}`, channel_id: 'G3' })), { id: 'Q999', channel_id: 'C2' }];
  assert.deepEqual((await w.list()).slack.planned, { count: 0, more: true }, 'the one for there is beyond what is looked through');
});

test('planned messages that can not be looked up are said to be unknown, and an app that is changed meanwhile is asked to cancel nothing', async (t) => {
  const w = await start(t);
  w.slack.planned = [{ id: 'Q1', channel_id: 'C2' }];
  w.before = async (url) => { if (/scheduledMessages/.test(url)) throw new Error('away'); };
  assert.deepEqual((await w.silent('slack', 'C2')).planned, { count: null });
  assert.deepEqual(await w.rows(), ['slack C2 launch'], 'silent all the same');
  const { slack } = await w.list();
  assert.deepEqual([slack.state, slack.planned], ['ok', { count: null }]);
  await assert.rejects(w.own.unplan(w.sam, { id: w.bot, mark: 'x' }), { code: 'planned_changed' });
  w.before = async () => {};
  const { mark } = (await w.list()).slack.planned;
  w.before = async (url) => { if (/scheduledMessages/.test(url)) await db.query('UPDATE bot_slack_apps SET version = 70 WHERE bot_id = $1', [w.bot]); };
  await assert.rejects(w.own.unplan(w.sam, { id: w.bot, mark }), { code: 'planned_changed' });
  assert.equal(w.slack.planned.length, 1);
  await db.query("UPDATE bot_slack_apps SET status = 'broken' WHERE bot_id = $1", [w.bot]);
  assert.equal((await w.list()).slack.planned, undefined, 'no app that works: nothing to ask');
});

test('silent in new channels: what is listed stays as it is, any other is silent until its owner lets it speak, and nothing else is told', async (t) => {
  const w = await start(t);
  const there = async (channelId) => (await db.query("SELECT quiet_there(jsonb_build_object('surface', 'slack', 'botId', $1::text, 'channelId', $2::text)) AS yes", [w.bot, channelId])).rows[0].yes;
  const set = async (silent, o, listed) => w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent, listed: listed ?? (await w.list()).slack.listed }, o);
  const known = async () => (await db.query('SELECT surface, known FROM quiet_new WHERE bot_id = $1', [w.bot])).rows.map((r) => `${r.surface} ${[...r.known].sort()}`);
  const silentOnes = async () => (await w.list()).slack.channels.filter((c) => c.silent).map((c) => `${c.id}${c.isNew ? ' new' : ''}`).sort();
  await w.silent('slack', 'G3');
  w.slack.planned = [{ id: 'Q1', channel_id: 'C2' }, { id: 'Q2', channel_id: 'G4' }];
  const { planned } = await set(true);
  assert.equal(planned.count, 1, 'one planned for a channel that is not listed');
  assert.deepEqual(await known(), ['slack C2,G3']);
  assert.deepEqual([await there('C2'), await there('G3'), await there('G4'), await there('C77'), await there('D1')], [false, true, true, true, false]);
  const { slack, discord } = await w.list();
  assert.deepEqual([slack.newSilent, discord.newSilent, slack.hidden], [true, false, 0]);
  assert.doesNotMatch(told(slack.channels), /G4|secret/);
  w.slack.rooms.C6 = { name: 'later' };
  w.slack.members.C6 = ['UBOT', 'U7'];
  assert.deepEqual(await silentOnes(), ['C6 new', 'G3']);
  await w.silent('slack', 'C6', false);
  assert.deepEqual([await silentOnes(), await there('C6'), await known()], [['G3'], false, ['slack C2,C6,G3']]);
  await w.silent('slack', 'C6');
  w.slack.members.C6 = ['UBOT'];
  await w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: (await w.list()).slack.mark });
  assert.equal(await there('C6'), false);
  Object.assign(w.slack.rooms, { C8: { name: 'last' } });
  w.slack.members.C8 = ['UBOT', 'U7'];
  await set(false);
  assert.deepEqual([await known(), await silentOnes(), await there('G4')], [[], ['C8', 'G3'], false], 'what the list shows as silent stays so');
});

test('silent in new channels: only for the list as it was shown, by its owner, while the service answers', async (t) => {
  const w = await start(t);
  const set = (silent, listed, { who = w.sam, service = 'slack', claim } = {}) => w.own.silentInNew(who, { id: w.bot, service, silent, listed }, { claim });
  const listed = async (service = 'slack') => (await w.list())[service].listed;
  const none = async () => assert.equal((await db.query('SELECT count(*)::int AS n FROM quiet_new WHERE bot_id = $1', [w.bot])).rows[0].n, 0);
  const seen = await listed();
  for (const bad of [undefined, 1]) await assert.rejects(set(true, bad), { code: 'bad_request' });
  await assert.rejects(set('yes', seen), { code: 'bad_request' });
  await assert.rejects(set(true, seen, { service: 'web' }), { code: 'bad_request' });
  await assert.rejects(set(true, seen, { service: 'discord' }), { code: 'channels_changed' });
  await assert.rejects(set(true, seen, { who: w.kim }), { code: 'no_such_bot' });
  await assert.rejects(set(true, seen, { claim: async () => { throw Object.assign(new Error('over'), { code: 'signed_out' }); } }), { code: 'signed_out' });
  await assert.rejects(set(false, seen), { code: 'channels_changed' }, 'it is not on');
  w.slack.members.G4 = ['UBOT', 'U7'];
  await assert.rejects(set(true, seen), { code: 'channels_changed' }, 'one more than was shown');
  const now = await listed();
  w.before = async () => { throw new Error('away'); };
  await assert.rejects(set(true, now), { code: 'channels_changed' });
  assert.deepEqual([await listed(), (await w.list()).slack.newSilent], [undefined, false]);
  w.before = async () => { await db.query('UPDATE bot_slack_apps SET version = 70 WHERE bot_id = $1', [w.bot]); };
  await assert.rejects(set(true, now), { code: 'channels_changed' }, 'another app meanwhile');
  await none();
  w.before = async () => {};
  await set(true, await listed('discord'), { service: 'discord' });
  await assert.rejects(set(true, await listed('discord'), { service: 'discord' }), { code: 'channels_changed' }, 'on already, from another tab');
  const left = await listed('discord');
  w.discord.channels.get('300').permission_overwrites = [{ id: '400', type: 0, allow: '0', deny: String((1n << 10n) | (1n << 16n)) }];
  await assert.rejects(set(false, left, { service: 'discord' }), { code: 'channels_changed' });
});

test('silent in new channels: the same channels are not enough, the app and where it is silent must be as shown too', async (t) => {
  const w = await start(t);
  const set = (silent, listed) => w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent, listed });
  const { slack: first } = await w.list();
  await w.replaceSlackApp();
  const { slack: second } = await w.list();
  assert.deepEqual([second.state, told(second.channels)], ['ok', told(first.channels)], 'another app that is in the same ones');
  await assert.rejects(set(true, first.listed), { code: 'channels_changed' });
  const { now } = await w.silent('slack', 'C2');
  assert.deepEqual(now, { ...(await w.list()).slack }, 'a change gives back all of it as it stands');
  await assert.rejects(set(true, second.listed), { code: 'channels_changed' }, 'silent in one more, from another tab');
  const on = (await set(true, now.listed)).now;
  assert.equal(on.newSilent, true);
  await w.silent('slack', 'C2', false);
  await assert.rejects(set(false, on.listed), { code: 'channels_changed' }, 'C2 was still shown as silent');
  const { now: last } = await w.silent('slack', 'G3');
  assert.deepEqual(last.channels.filter((c) => c.silent).map((c) => c.id), ['G3']);
  assert.equal((await set(false, last.listed)).now.newSilent, false);
});

test('silent in new channels: what was shown before it was ended and chosen again elsewhere no longer counts, whatever is listed', async (t) => {
  const w = await start(t);
  const set = async (silent, listed) => w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent, listed: listed ?? (await w.list()).slack.listed });
  const shown = (s) => ({ ...s, listed: '', mark: '' });
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C9', 'old')", [w.bot]);
  const { now: old } = await set(true);
  await set(false);
  const { now: again } = await set(true);
  assert.deepEqual(shown(again), shown(old), 'it looks the same');
  await assert.rejects(set(false, old.listed), { code: 'channels_changed' });
  await assert.rejects(w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: old.mark }), { code: 'channels_changed' });
  await db.query("UPDATE quiet_new SET known = known || '{C77}' WHERE bot_id = $1", [w.bot]);
  await assert.rejects(set(false, again.listed), { code: 'channels_changed' }, 'one that is not listed was let in');
  const { slack: next } = await w.list();
  await db.query("UPDATE quiet_channels SET channel_id = 'C78' WHERE bot_id = $1", [w.bot]);
  assert.deepEqual(shown((await w.list()).slack), shown(next));
  await assert.rejects(set(false, next.listed), { code: 'channels_changed' }, 'silent in another one that is not listed');
  const { slack: last } = await w.list();
  await w.replaceSlackApp();
  await assert.rejects(w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: last.mark }), { code: 'channels_changed' }, 'another app');
  await w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: (await w.list()).slack.mark });
  assert.equal((await set(false)).now.newSilent, false);
});

test('those not listed are not let go for another app either where that one only answers in direct messages, or its owner has no account there', async (t) => {
  for (const [state, sql] of [['dm', 'UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1'], ['account', "DELETE FROM identities WHERE surface = 'slack' AND user_id = (SELECT user_id FROM bots WHERE id = $1)"]]) {
    const w = await start(t);
    await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C9', 'old')", [w.bot]);
    await db.query(sql, [w.bot]);
    const { slack: old } = await w.list();
    assert.deepEqual([old.state, old.hidden], [state, 1]);
    await w.replaceSlackApp();
    const { slack: next } = await w.list();
    assert.deepEqual([next.state, next.hidden], [state, 1]);
    const forget = (mark) => w.own.forget(w.sam, { id: w.bot, service: 'slack', mark });
    await assert.rejects(forget(old.mark), { code: 'channels_changed' });
    assert.deepEqual(await w.rows(), ['slack C9 old']);
    await forget(next.mark);
    assert.deepEqual(await w.rows(), []);
  }
});

test('a change gives back no channel its owner may not see any more once Slack was asked what is planned', async (t) => {
  for (const [what, state] of [['app', 'failed'], ['account', 'account'], ['allowed', 'account']]) {
    for (const how of ['silent', 'new', 'forget']) {
      const w = await start(t);
      await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C9', 'old')", [w.bot]);
      if (how === 'forget') await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'G3', 'board')", [w.bot]); // so that Slack is asked at all
      const { listed, mark } = (await w.list()).slack;
      let once = false;
      w.before = async (url) => {
        if (!/scheduledMessages/.test(url) || once) return;
        once = true;
        if (what === 'app') await w.replaceSlackApp();
        else if (what === 'account') await db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.sam]);
        else w.refused.add('slack:U7');
      };
      const now = how === 'silent' ? await w.silent('slack', 'C2') : how === 'new' ? await w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent: true, listed })
        : await w.own.forget(w.sam, { id: w.bot, service: 'slack', mark });
      assert.ok(once, `${what} ${how}`);
      assert.deepEqual([now.now.state, now.now.channels, now.now.listed], [state, [], undefined], `${what} ${how}`);
      assert.doesNotMatch(JSON.stringify(now, (key, value) => (key === 'mark' && /^[\w-]{43}$/.test(value) ? undefined : value)), /launch|board|C2|G3/); // a mark has any letters
    }
  }
});

test('silent in new channels: ending it never makes more than 500 silent one by one, nor some of them speak', async (t) => {
  const w = await start(t);
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) SELECT $1, 'slack', 'C9' || i, 'x' FROM generate_series(1, 499) i", [w.bot]);
  await db.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'slack', '{}')", [w.bot]);
  const { listed } = (await w.list()).slack;
  await assert.rejects(w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent: false, listed }), { code: 'too_many_silent' });
  assert.deepEqual([(await w.rows()).length, (await w.list()).slack.newSilent], [499, true]);
});

test('less for others in a channel: one choice at a time, on both services, and what nobody was asked about is not widened', async (t) => {
  const w = await start(t);
  const only = async (service = 'slack', id = 'C2') => { const c = (await w.list())[service].channels.find((x) => x.id === id); return [c.silent, c.only]; };
  for (const [choice, shown, limits, quiet] of [
    ['mentions', [false, 'mentions'], ['slack C2 mentions launch'], []],
    ['owner', [false, 'owner'], ['slack C2 owner launch'], []],
    ['silent', [true, undefined], [], ['slack C2 launch']],
    ['owner', [false, 'owner'], ['slack C2 owner launch'], []],
    ['usual', [false, undefined], [], []],
  ]) {
    const { now } = await w.choose('slack', 'C2', choice);
    assert.deepEqual([await only(), await w.limits(), await w.rows()], [shown, limits, quiet], choice);
    assert.equal(now.channels.find((c) => c.id === 'C2').only, shown[1]);
  }
  await w.choose('discord', '300', 'owner');
  assert.deepEqual([await only('discord', '300'), await only()], [[false, 'owner'], [false, undefined]]);
  const seen = await w.markOf('slack', 'C2');
  await w.choose('slack', 'C2', 'owner');
  await assert.rejects(w.choose('slack', 'C2', 'usual', {}, seen), { code: 'channels_changed' }, 'another tab chose since');
  await assert.rejects(w.choose('slack', 'C2', 'usual', {}, (await w.list()).slack.channels.find((c) => c.id === 'G3').mark), { code: 'channels_changed' }, 'of another channel');
  for (const id of ['G4', 'C5']) await assert.rejects(w.choose('slack', id, 'owner'), { code: 'no_such_channel' });
  const claim = async () => { throw Object.assign(new Error('over'), { code: 'signed_out' }); };
  await assert.rejects(w.choose('slack', 'C2', 'usual', { claim }), { code: 'signed_out' });
  assert.deepEqual(await w.limits(), ['discord 300 owner plans', 'slack C2 owner launch']);
});

test('a yes to more in a channel counts only for the app and the account it was asked about', async (t) => {
  for (const [what, change] of [
    ['another app', (w) => w.replaceSlackApp()],
    ['another account', async (w) => {
      for (const id of Object.keys(w.slack.members)) w.slack.members[id] = ['UBOT', 'U70'];
      await db.query("UPDATE identities SET external_user_id = 'U70' WHERE user_id = $1 AND surface = 'slack'", [w.sam]);
    }],
  ]) {
    const w = await start(t);
    await w.choose('slack', 'C2', 'owner');
    const mark = await w.markOf('slack', 'C2');
    await w.choose('slack', 'G3', 'silent');
    assert.equal(await w.markOf('slack', 'C2'), mark, 'another channel makes no difference');
    await change(w);
    const c = (await w.list()).slack.channels.find((x) => x.id === 'C2');
    assert.deepEqual([c.name, c.only], ['launch', 'owner'], `${what}: the same channel and choice`);
    await assert.rejects(w.choose('slack', 'C2', 'usual', {}, mark), { code: 'channels_changed' }, what);
    assert.deepEqual(await w.limits(), ['slack C2 owner launch']);
    await w.choose('slack', 'C2', 'usual', {}, c.mark);
    assert.deepEqual(await w.limits(), []);
  }
});

for (const [what, when] of [['its channels are shown', /^SELECT channel_id AS id, only_for/], ['a choice is saved', /^INSERT INTO channel_limits/]]) {
  for (const change of ['version = version + 1', 'channels = false']) test(`a bot’s own app stays as it is while ${what}: ${change} waits`, async (t) => {
    let on = false;
    let asked = null;
    let done = false;
    const w = await start(t, { within: async (sql, { bot }) => {
      if (on && !asked && when.test(sql)) {
        asked = db.query(`UPDATE bot_slack_apps SET ${change} WHERE bot_id = $1`, [bot]).then(() => { done = true; });
        await new Promise((resolve) => { setTimeout(resolve, 150); });
      }
      if (on && asked && /^(SELECT channel_id AS id, only_for|INSERT INTO channel_limits)/.test(sql)) before.push(done);
    } });
    const before = [];
    const mark = await w.markOf('slack', 'C2');
    on = true;
    await (what.includes('saved') ? w.choose('slack', 'C2', 'owner', {}, mark) : w.list());
    await asked;
    assert.deepEqual([before[0], done], [false, true]);
  });
}

test('no longer silent in new ones: the most counts a channel once, and one has one choice', async (t) => {
  const w = await start(t);
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) SELECT $1, 'slack', 'C9' || i, 'x' FROM generate_series(1, 499) i", [w.bot]);
  await db.query("INSERT INTO channel_limits (bot_id, surface, channel_id, name, only_for) VALUES ($1, 'slack', 'C2', 'launch', 'owner')", [w.bot]);
  await db.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'slack', ARRAY['G3'])", [w.bot]);
  await w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent: false, listed: (await w.list()).slack.listed });
  assert.deepEqual([(await w.rows()).length, (await w.rows()).includes('slack C2 launch'), await w.limits()], [500, true, []]);
});

test('less for others: channels not listed are counted without a name, let go only as counted, and a new one that was silent is known after', async (t) => {
  const w = await start(t);
  await w.choose('slack', 'C2', 'owner');
  await w.silent('slack', 'G3');
  const was = (await w.list()).slack.listed;
  await w.choose('slack', 'C2', 'mentions');
  await assert.rejects(w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent: true, listed: was }), { code: 'channels_changed' }, 'the same channels, but it does more in one');
  w.slack.members.C2 = ['UBOT'];
  const one = (await w.list()).slack;
  assert.deepEqual([one.hidden, one.less], [1, 1]);
  w.slack.members.G3 = ['UBOT'];
  const both = (await w.list()).slack;
  assert.deepEqual([both.hidden, both.less], [2, 1]);
  assert.doesNotMatch(told(both), /launch|board|C2|G3|mentions/);
  await assert.rejects(w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: one.mark }), { code: 'channels_changed' });
  await w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: both.mark });
  assert.deepEqual([await w.limits(), await w.rows()], [[], []]);
  Object.assign(w.slack.members, { C2: ['UBOT', 'U7'], G3: ['UBOT', 'U7'] });
  await w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent: true, listed: (await w.list()).slack.listed });
  Object.assign(w.slack.rooms, { C6: { name: 'fresh' } });
  w.slack.members.C6 = ['UBOT', 'U7'];
  await w.choose('slack', 'C6', 'owner');
  const c = (await w.list()).slack.channels.find((x) => x.id === 'C6');
  assert.deepEqual([c.silent, c.only, c.isNew], [false, 'owner', undefined]);
});

test('500 channels are the most, and one of them can still be saved again', async (t) => {
  const w = await start(t);
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) SELECT $1, 'slack', 'C9' || i, 'x' FROM generate_series(1, 499) i", [w.bot]);
  await w.silent('slack', 'C2');
  for (const choice of ['silent', 'owner']) await assert.rejects(w.choose('slack', 'G3', choice), { code: 'too_many_silent' });
  for (const choice of ['silent', 'owner', 'mentions', 'silent']) await w.choose('slack', 'C2', choice);
  assert.equal((await w.rows()).length, 500);
});

let made = 0; // one after the other, also where the clock says the same
/** A rule of Sam's bot, as it is saved. */
const ruleOf = async (w, spec = {}, { first = null, bot = w.bot } = {}) => (await db.query("INSERT INTO triggers (bot_id, kind, spec, first_id, created_at) VALUES ($1, 'rule', $2, $3, '2026-12-01'::timestamptz + $4 * interval '1 second') RETURNING id", [bot, { on: 'mention', who: 'anyone', words: ['refund'], do: 'message', ...spec }, first, ++made])).rows[0].id;
const skipped = async (w) => (await db.query('SELECT rule_id, surface, channel_id, name FROM rule_skips WHERE bot_id = $1 ORDER BY surface, channel_id, rule_id', [w.bot])).rows.map((r) => `${r.rule_id} ${r.surface} ${r.channel_id} ${r.name}`);
const turn = async (w, rule, on, { service = 'slack', channel = 'C2', mark, user = w.sam, claim } = {}) => w.own.ruleThere(user, { id: w.bot, service, channel, rule, on, mark: mark ?? await w.markOf(service, channel) }, { claim });

test('a rule is off in one channel and on there again, and goes everywhere else, also once it is changed', async (t) => {
  const w = await start(t);
  assert.equal('rules' in (await w.list()).slack, false, 'without rules there is nothing to say');
  const any = await ruleOf(w);
  const [inSlack, inDiscord] = [await ruleOf(w, { on: 'channel', app: 'slack' }), await ruleOf(w, { on: 'channel', app: 'discord' })];
  const at = await w.list();
  assert.deepEqual([at.slack.rules.map((r) => r.id), at.discord.rules.map((r) => r.id)], [[any, inSlack], [any, inDiscord]], 'only those that can hear it');
  await db.query(`UPDATE bots SET home_channel = '{"surface":"slack"}' WHERE id = $1`, [w.bot]);
  let key = 0;
  const fires = async (id, channelId) => (await asService(db, 'gateway').query("SELECT rule_fire($1, 'slack', 7, $2, $3, 'a refund', false) AS came", [id, `m${++key}`, { surface: 'slack', botId: w.bot, gen: 7, channelId, threadId: 't' }])).rows[0].came;
  const { now } = await turn(w, any, false);
  assert.deepEqual([now.channels.find((c) => c.id === 'C2').rulesOff, now.channels.find((c) => c.id === 'G3').rulesOff, now.rules.map((r) => r.offIn)], [[any], undefined, [1, 0]]);
  assert.deepEqual([await skipped(w), await fires(any, 'C2'), await fires(any, 'G3'), await fires(inSlack, 'C2')], [[`${any} slack C2 launch`], 'off', 'sent', 'sent']);
  await turn(w, any, false, { service: 'discord', channel: '300' });
  assert.equal((await w.list()).slack.rules[0].offIn, 2);
  // Changed: another id, off where it was.
  await db.query('DELETE FROM runs WHERE bot_id = $1', [w.bot]);
  const next = await db.transaction(async (tx) => { await tx.query('DELETE FROM triggers WHERE id = $1', [any]); return (await tx.query("INSERT INTO triggers (bot_id, kind, spec, first_id) VALUES ($1, 'rule', $2, $3) RETURNING id", [w.bot, { on: 'mention', who: 'anyone', words: ['x'], do: 'message' }, any])).rows[0].id; });
  assert.deepEqual((await w.list()).slack.channels.find((c) => c.id === 'C2').rulesOff, [next]);
  await assert.rejects(turn(w, any, true), { code: 'rule_gone' });
  await turn(w, next, true);
  assert.deepEqual([await skipped(w), await fires(next, 'C2')], [[`${any} discord 300 plans`], 'sent']);
});

test('a rule is turned off only by its owner, in a channel on the list, as it was shown there', async (t) => {
  const w = await start(t);
  const rule = await ruleOf(w);
  const other = (await db.query("INSERT INTO bots (user_id, name, ready_at) VALUES ($1, 'other', now()) RETURNING id", [w.sam])).rows[0].id;
  const claim = async () => { throw Object.assign(new Error('over'), { code: 'signed_out' }); };
  for (const [code, id, o] of [
    ['no_such_bot', rule, { user: w.kim }], ['no_such_channel', rule, { channel: 'G4' }], ['no_such_channel', rule, { channel: 'C5' }], ['signed_out', rule, { claim }],
    ['rule_gone', await ruleOf(w, {}, { bot: other }), {}], ['rule_gone', await ruleOf(w, { on: 'channel', app: 'discord' }), {}], ['bad_request', 'x', {}], ['bad_request', rule, { service: 'mail', mark: 'x' }],
    ['channels_changed', rule, { mark: await w.markOf('slack', 'G3') }],
  ]) await assert.rejects(turn(w, id, false, o), { code }, code);
  await assert.rejects(turn(w, rule, 'no'), { code: 'bad_request' });
  const mark = await w.markOf('slack', 'C2');
  await turn(w, rule, false, { mark });
  await assert.rejects(turn(w, rule, true, { mark }), { code: 'channels_changed' }, 'another tab turned it off since');
  await assert.rejects(w.choose('slack', 'C2', 'usual', {}, mark), { code: 'channels_changed' });
  const seen = await w.markOf('slack', 'C2');
  await w.replaceSlackApp();
  await assert.rejects(turn(w, rule, true, { mark: seen }), { code: 'channels_changed' }, 'seen with another app');
  assert.deepEqual(await skipped(w), [`${rule} slack C2 launch`]);
  await db.query("INSERT INTO rule_skips (rule_id, bot_id, surface, channel_id, name) SELECT $1, $2, 'discord', '9' || i, 'x' FROM generate_series(1, 499) i", [rule, w.bot]);
  await assert.rejects(turn(w, rule, false, { channel: 'G3' }), { code: 'too_many_skips' });
});

test('where a rule is off in a channel that is not listed any more is counted without a name, and let go only as counted', async (t) => {
  const w = await start(t);
  const rule = await ruleOf(w);
  await turn(w, rule, false);
  const { listed } = (await w.list()).slack;
  w.slack.members.C2 = ['UBOT'];
  const one = (await w.list()).slack;
  assert.deepEqual([one.hidden, one.less, one.rules[0].offIn], [1, 1, 1]);
  assert.doesNotMatch(told(one), /launch|C2/);
  await turn(w, rule, false, { channel: 'G3' });
  await assert.rejects(w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent: true, listed }), { code: 'channels_changed' });
  await assert.rejects(w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: one.mark }), { code: 'channels_changed' });
  await w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: (await w.list()).slack.mark });
  assert.deepEqual(await skipped(w), [`${rule} slack G3 board`]);
});

test('what was chosen for a rule that hears another service now is not counted, and not let go with what is', async (t) => {
  const w = await start(t);
  const rule = await ruleOf(w, { on: 'channel', app: 'slack' });
  await turn(w, rule, false);
  await db.query("UPDATE triggers SET spec = spec || '{\"app\":\"discord\"}' WHERE id = $1", [rule]);
  await w.choose('slack', 'C2', 'owner');
  w.slack.members.C2 = ['UBOT'];
  const { slack, discord } = await w.list();
  assert.deepEqual([slack.rules, slack.hidden, discord.rules[0].offIn], [undefined, 1, 0]);
  assert.equal((await createTriggerStore(asService(db, 'web')).list(w.sam, 'rule', w.bot, { looks: true }))[0].offIn, 0);
  await w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: slack.mark });
  assert.deepEqual([await w.limits(), await skipped(w)], [[], [`${rule} slack C2 launch`]]);
});

test('ending what it did less in a channel that is not listed does not end its silence there, if that one counts as new', async (t) => {
  const w = await start(t);
  const rule = await ruleOf(w);
  await turn(w, rule, false);
  await w.choose('slack', 'G3', 'owner');
  const members = { ...w.slack.members };
  for (const id of ['G3', 'C2']) w.slack.members[id] = ['UBOT'];
  await w.own.silentInNew(w.sam, { id: w.bot, service: 'slack', silent: true, listed: (await w.list()).slack.listed });
  const { slack } = await w.list();
  assert.deepEqual([slack.hidden, slack.less], [2, 2]);
  await w.own.forget(w.sam, { id: w.bot, service: 'slack', mark: slack.mark });
  assert.deepEqual([await skipped(w), await w.limits()], [[], []]);
  Object.assign(w.slack.members, members);
  const now = (await w.list()).slack.channels;
  assert.deepEqual(['G3', 'C2'].map((id) => { const c = now.find((x) => x.id === id); return [c.silent, c.isNew]; }), [[true, true], [true, true]]);
});

test('nothing is saved or told once the session ran out while it waited', async (t) => {
  let late = false;
  const w = await start(t, { within: async (sql) => { if (late && /^(INSERT INTO rule_skips|INSERT INTO channel_limits|SELECT channel_id AS id, only_for)/.test(sql)) await new Promise((resolve) => { setTimeout(resolve, 400); }); } });
  const rule = await ruleOf(w);
  const mark = await w.markOf('slack', 'C2');
  late = true;
  const claim = () => { const expiresAt = new Date(Date.now() + 300).toISOString(); return async () => ({ expiresAt }); };
  const left = () => { const expiresAt = new Date(Date.now() + 60_000).toISOString(); return async () => ({ expiresAt }); };
  await assert.rejects(turn(w, rule, false, { mark, claim: claim() }), { code: 'signed_out' });
  await assert.rejects(w.choose('slack', 'C2', 'owner', { claim: claim() }, mark), { code: 'signed_out' });
  await assert.rejects(w.own.list(w.sam, w.bot, { claim: claim() }), { code: 'signed_out' });
  assert.deepEqual([await skipped(w), await w.limits()], [[], []]);
  await turn(w, rule, false, { mark, claim: left() });
  assert.equal((await skipped(w)).length, 1);
});

test('turning a rule off waits for nobody who waits for it: its owner comes before the bot, as where a rule is changed or goes off', async (t) => {
  let other = null;
  const w = await start(t, { within: async (sql, { sam, bot }) => {
    if (other || !/^INSERT INTO rule_skips/.test(sql)) return;
    other = db.transaction(async (tx) => {
      await tx.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [sam]);
      await tx.query('SELECT 1 FROM bots WHERE id = $1 FOR SHARE', [bot]);
    });
    await new Promise((resolve) => { setTimeout(resolve, 150); });
  } });
  const rule = await ruleOf(w);
  await turn(w, rule, false);
  await other;
  assert.equal((await skipped(w)).length, 1);
});

test('the page reaches both with a session of its own, from its own address only', async (t) => {
  const w = await start(t);
  const origin = 'https://archie.example';
  const serve = async (ownChannels) => {
    const server = createWeb({ db, origin, oauth: {}, onboarding: {}, allowed: () => true, ownChannels });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => { server.close(resolve); }));
    return async (path, body, session, from = origin) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { origin: from, 'content-type': 'application/json', ...(session ? { cookie: `__Host-archie_session=${session}` } : {}) }, body: JSON.stringify(body) });
      return [res.status, await res.json()];
    };
  };
  const call = await serve(w.own);
  const [mine, theirs] = [await openSession(db, w.sam), await openSession(db, w.kim)];
  const change = { id: w.bot, service: 'slack', channel: 'C2', choice: 'silent', mark: await w.markOf('slack', 'C2') };
  assert.equal((await call('/api/bots/channels', { id: w.bot }))[0], 401);
  assert.equal((await call('/api/bots/channels/choose', change, mine, 'https://other.example'))[0], 403);
  assert.deepEqual((await call('/api/bots/channels/choose', change, theirs))[1], { error: 'no_such_bot' });
  assert.deepEqual(await call('/api/bots/channels/choose', change, mine), [200, { ok: true, now: (await w.list()).slack }]);
  const [status, { services }] = await call('/api/bots/channels', { id: w.bot }, mine);
  assert.deepEqual([status, services[0].channels.find((c) => c.id === 'C2').silent], [200, true]);
  const [, turned] = await call('/api/bots/channels/new', { id: w.bot, service: 'slack', silent: true, listed: services[0].listed }, mine);
  assert.deepEqual([turned.ok, turned.now.newSilent], [true, true]);
  const rule = await ruleOf(w);
  const off = { id: w.bot, service: 'slack', channel: 'G3', rule, on: false, mark: await w.markOf('slack', 'G3') };
  assert.deepEqual([(await call('/api/bots/channels/rule', off))[0], (await call('/api/bots/channels/rule', off, theirs))[1]], [401, { error: 'no_such_bot' }]);
  assert.deepEqual((await call('/api/bots/channels/rule', off, mine))[1].now.channels.find((c) => c.id === 'G3').rulesOff, [rule]);
  assert.deepEqual((await (await serve(null))('/api/bots/channels', { id: w.bot }, mine))[1], { error: 'not_configured' });
});
