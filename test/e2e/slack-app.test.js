// A bot with its own Slack app: its own tokens, live connection and messages (providers.js: addSlackApp), beside the shared archie.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before } from 'node:test';
import { startWorld, until } from './app.js';
import { missing, playIn, scenario, wording } from './pieces.js';

const [SAM, KIM] = ['U1', 'U2'];
const needs = ['G', 'SA'];
const [DELETE, yes] = wording.deleteAccount;
let w;
let sam;
let kim;
let owl;

playIn(() => w);
before(async () => {
  if (missing(needs).length) return;
  w = await startWorld({ machines: 4, people: [`slack:${SAM}`, `slack:${KIM}`] });
  sam = await w.signUp(SAM);
  kim = await w.signUp(KIM);
  await w.newBot(SAM, 'owl', 'Answer about owls');
  await w.newBot(KIM, 'fox', 'Answer about foxes');
}, { timeout: 180_000 });
after(() => w?.close(), { timeout: 60_000 });

const link = (browser, bot, app) => browser.try('/api/bots/slack-app', { bot, ...app.tokens });
const code = (r) => (r.status === 200 ? 'ok' : r.body?.error ?? `HTTP ${r.status}`);
const card = async (browser, name) => (await browser.state()).bots.find((b) => b.name === name);
const connected = (app) => until(() => app.socket.connections() === 1, 'its connection to Slack', 60_000);
const settle = (ms = 4000) => new Promise((r) => { setTimeout(r, ms); });
const said = (app, channel, expected, from = 0) => until(() => app.slack.messages.slice(from).find((m) => m.channel === channel && expected.test(m.text)), () => `${expected} in ${channel}: ${JSON.stringify(app.slack.messages)}`, 60_000);
const secrets = async () => (await w.db.query('SELECT ref FROM discord_secrets')).rows.length;
/** True if any file under the world's folder holds this text. */
const onDisk = (text) => {
  const look = (dir) => readdirSync(dir, { withFileTypes: true }).some((e) => {
    const f = `${dir}/${e.name}`;
    if (e.isDirectory()) return look(f);
    try { return e.isFile() && readFileSync(f).includes(text); } catch { return false; }
  });
  return look(w.base);
};

scenario('SA1 a bot gets its own Slack app: it answers its owner there, in its own name, and the shared archie goes on', { needs }, async () => {
  const { url } = await sam.post('/api/bots/slack-app/link', { bot: 'owl' });
  assert.equal(new URL(url).host, 'api.slack.com');
  owl = await w.providers.addSlackApp('AOWL');
  assert.equal(code(await sam.try('/api/bots/slack-app', { bot: 'owl', botToken: 'xoxb-made-up', appToken: owl.tokens.appToken })), 'slack_bad_bot_token');
  assert.equal(await secrets(), 0, 'nothing is kept of a refused one');
  assert.equal(code(await link(sam, 'owl', owl)), 'ok');
  assert.deepEqual((await card(sam, 'owl')).slackApp.status, 'ok');
  await connected(owl);
  const shared = w.slack.messages.length;
  owl.socket.deliver(owl.slack.dmFrom(SAM, 'what is your job'));
  await said(owl, `D${SAM}`, /owls/);
  const posts = owl.slack.calls.filter(([m]) => m === 'chat.postMessage').map(([, b]) => b);
  const icons = [...new Set(posts.map((b) => b.icon_url))];
  assert.ok(posts.length && icons.length === 1 && icons[0], 'every message shows the bot\'s picture');
  const picture = await fetch(icons[0]);
  assert.deepEqual([picture.status, picture.headers.get('content-type')], [200, 'image/png'], 'and Slack can get it without a sign-in');
  owl.socket.deliver(owl.slack.mention(SAM, 'what is your job'));
  await settle();
  assert.ok(!owl.slack.messages.some((m) => m.channel === 'C1'), 'a mention in a channel gets nothing until its owner allows it');
  const { id, version } = (await card(sam, 'owl')).slackApp;
  assert.equal(code(await kim.try('/api/bots/slack-app/permission', { id, version, permission: 'channels', on: true })), 'changed', 'only the owner switches it');
  assert.equal(code(await sam.try('/api/bots/slack-app/permission', { id, version, permission: 'channels', on: true })), 'ok');
  owl.socket.deliver(owl.slack.mention(SAM, 'what is your job'));
  assert.ok((await said(owl, 'C1', /owls/)).thread, 'in a thread on the message');
  assert.equal(w.slack.messages.length, shared, 'nothing went through the shared archie');
  const had = owl.slack.messages.length;
  await w.say(SAM, 'owl what is your job', /owls/);
  assert.equal(owl.slack.messages.length, had, 'and the shared archie answers for itself');
});

scenario('SA2 nobody but the owner is heard, and nobody else can use the bot or the app', { needs }, async () => {
  const had = owl.slack.messages.length;
  owl.socket.deliver(owl.slack.dmFrom(KIM, 'what is your job'));
  owl.socket.deliver(owl.slack.mention(KIM, 'what is your job'));
  owl.socket.deliver(owl.slack.dmFrom('USTRANGER', 'what is your job'));
  owl.socket.deliver(owl.slack.mention('USTRANGER', 'what is your job'));
  await settle();
  assert.equal(owl.slack.messages.length, had);
  assert.equal(owl.socket.pending.size, 0, 'Slack need not send them again');
  assert.ok(!(await w.db.query("SELECT 1 FROM identities WHERE external_user_id = 'USTRANGER'")).rows.length);
  assert.equal(code(await link(kim, 'owl', await w.providers.addSlackApp('AKIM'))), 'no_such_bot');
  assert.equal(code(await link(kim, 'fox', owl)), 'slack_app_taken');
});

scenario('SA2b others in a channel, once the owner lets them: a reply without tools or folders, and only there', { needs }, async () => {
  const { id, version } = (await card(sam, 'owl')).slackApp;
  const flip = async (browser, permission, on) => code(await browser.try('/api/bots/slack-app/permission', { id, version, permission, on }));
  const runs = async () => (await w.db.query('SELECT count(*)::int AS n FROM runs')).rows[0].n;
  assert.equal(await flip(kim, 'guests', true), 'changed', 'only the owner switches it');
  assert.equal(await flip(sam, 'guests', true), 'ok');
  assert.equal((await card(sam, 'owl')).slackApp.permissions.guests, true);
  owl.slack.scopes.push('channels:read');
  owl.slack.rooms.C7 = { is_mpim: true };
  const [had, before2] = [owl.slack.messages.length, await runs()];
  owl.socket.deliver(owl.slack.mention('USTRANGER', 'run: cat ~/.claude.json'));
  const answer = await said(owl, 'C1', /They said/, had);
  assert.equal(answer.text, 'owl here, tools "", home 0, before 0. They said: run: cat ~/.claude.json');
  assert.ok(answer.thread, 'in a thread on the message');
  assert.equal(await runs(), before2, 'no run of the owner\'s was made');
  const quiet = owl.slack.messages.length;
  owl.socket.deliver(owl.slack.dmFrom('USTRANGER', 'and here?'));
  owl.socket.deliver(owl.slack.mention('USTRANGER', 'and in our group?', { channel: 'C7' }));
  await settle();
  assert.equal(owl.slack.messages.length, quiet, 'not in a direct message, also not of a group');
  assert.ok(!(await w.db.query("SELECT 1 FROM identities WHERE external_user_id = 'USTRANGER'")).rows.length);
  assert.equal(await flip(sam, 'guests', false), 'ok');
  owl.socket.deliver(owl.slack.mention('USTRANGER', 'still there?'));
  await settle();
  assert.equal(owl.slack.messages.length, quiet, 'off again');
});

scenario('SA2c joining in on its own, once the owner lets it: one message that says nobody asked, or none, and never without the switch', { needs }, async () => {
  owl.slack.scopes.push('channels:history', 'channels:read');
  const talk = (channel, text) => owl.socket.deliver(owl.slack.event({ type: 'message', channel_type: 'channel', channel, user: 'USTRANGER', text }));
  const looks = async () => (await w.db.query('SELECT place, status, spoke_at IS NOT NULL AS spoke FROM join_looks ORDER BY created_at')).rows;
  const flip = async (browser, on) => { const { id, version } = (await card(sam, 'owl')).slackApp; return code(await browser.try('/api/bots/slack-app/permission', { id, version, permission: 'joins', on })); };
  const [had, runs] = [owl.slack.messages.length, async () => (await w.db.query('SELECT count(*)::int AS n FROM runs')).rows[0].n];
  talk('C20', 'off by default?');
  await settle();
  assert.deepEqual([owl.slack.messages.length, await looks()], [had, []]);
  assert.equal(await flip(kim, true), 'changed', 'only the owner switches it');
  assert.equal(await flip(sam, true), 'ok');
  assert.equal((await card(sam, 'owl')).slackApp.permissions.joins, true);
  const choose = async (browser, level) => { const { id, version } = (await card(sam, 'owl')).slackApp; return code(await browser.try('/api/bots/slack-app/level', { id, version, permission: 'joins', level })); };
  assert.deepEqual([await choose(kim, 'chatty'), await choose(sam, 'chatty')], ['changed', 'ok']);
  assert.deepEqual((await card(sam, 'owl')).slackApp.levels, { guests: 'normal', joins: 'chatty' });
  const n0 = await runs();
  await until(async () => { talk('C20', 'which port is it?'); return (await looks()).length; }, 'a look', 60_000); // the gateway sees the switch at its next look
  talk('C21', 'nice weather');
  await until(async () => (await looks()).length === 2, 'a look at the other channel');
  await w.db.query('UPDATE join_looks SET due_at = now()'); // not the 20 seconds
  const answer = await said(owl, 'C20', /Nobody asked me/, had);
  assert.match(answer.text, /^tools "", home 0, \d+ read, last: which port is it\?\nNobody asked me/);
  assert.ok(answer.thread, 'in a thread on the message');
  await until(async () => (await looks()).every((l) => l.status === 'done'), 'both looks done');
  assert.deepEqual((await looks()).map((l) => [l.place, l.spoke]), [['C20', true], ['C21', false]]);
  assert.ok(!owl.slack.messages.some((m) => m.channel === 'C21'), 'nothing to add there');
  assert.equal(await runs(), n0, 'no run of the owner\'s was made');
  assert.ok(!w.log.includes('which port') && !w.log.includes('nice weather'), 'nothing of it is in the log');
  assert.equal(await flip(sam, false), 'ok');
});

scenario('SA3 the tokens are not on the page, in the log, in the database or readable on a disk', { needs }, async () => {
  for (const token of Object.values(owl.tokens)) {
    assert.ok(!JSON.stringify(await sam.state()).includes(token));
    assert.ok(!w.log.includes(token));
    assert.ok(!onDisk(token));
    for (const table of ['bot_slack_apps', 'discord_secrets', 'bots', 'surface_events']) {
      assert.ok(!(await w.db.query(`SELECT row_to_json(t)::text AS j FROM ${table} t`)).rows.some((r) => r.j.includes(token)), table);
    }
  }
});

scenario('SA4 revoked tokens: the card says so, nobody is written to, and new tokens bring it back', { needs }, async () => {
  const from = w.slack.messages.length;
  owl.socket.errors['auth.test'] = owl.socket.errors['apps.connections.open'] = 'token_revoked';
  owl.socket.cut();
  await until(async () => (await card(sam, 'owl')).slackApp.status === 'broken', 'the card to say it is broken', 90_000);
  assert.equal(w.slack.messages.length, from, 'the page says it, not a message');
  owl = await w.providers.addSlackApp('AOWL2');
  assert.equal(code(await link(sam, 'owl', owl)), 'ok');
  assert.equal(await secrets(), 1, 'the old tokens are gone');
  await connected(owl);
  owl.socket.deliver(owl.slack.dmFrom(SAM, 'what is your job'));
  await said(owl, `D${SAM}`, /owls/);
});

scenario('SA5 back to the shared archie: the connection ends and the tokens are deleted', { needs }, async () => {
  assert.equal(code(await sam.try('/api/bots/slack-app/remove', { bot: 'owl' })), 'ok');
  assert.ok(!('slackApp' in await card(sam, 'owl')));
  assert.equal(await secrets(), 0);
  await until(() => owl.socket.connections() === 0, 'its connection to end', 60_000);
  await w.say(SAM, 'owl what is your job', /owls/);
});

scenario('SA6 deleting a bot, and deleting the account, take the Slack app with them', { needs }, async () => {
  const one = await w.providers.addSlackApp('AOWL3');
  assert.equal(code(await link(sam, 'owl', one)), 'ok');
  await connected(one);
  await w.command(SAM, 'delete owl yes');
  await until(async () => !(await w.db.query("SELECT 1 FROM bot_slack_apps WHERE status <> 'disabled'")).rows.length, 'the app to be unlinked', 60_000);
  await until(() => one.socket.connections() === 0, 'its connection to end', 60_000);
  const two = await w.providers.addSlackApp('AFOX');
  assert.equal(code(await link(kim, 'fox', two)), 'ok');
  await connected(two);
  const r = await kim.try(DELETE, yes((await kim.state()).chats));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await until(async () => !(await w.db.query('SELECT 1 FROM identities WHERE external_user_id = $1', [KIM])).rows.length, 'the account to be gone', 180_000);
  assert.ok(!(await w.db.query("SELECT 1 FROM bot_slack_apps WHERE app_id = 'AFOX'")).rows.length);
  assert.ok(!(await w.db.query("SELECT 1 FROM discord_secrets WHERE ref LIKE '%AFOX%'")).rows.length);
  await until(() => two.socket.connections() === 0, 'its connection to end', 60_000);
});
