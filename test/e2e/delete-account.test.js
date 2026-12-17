// "Delete everything, account included": the checks at the end of L2 in the plan. Saved facts and connected tools join
// in once those pieces are here.
// Not covered: a crash right after a tool was asked to take back its sign-in (the stand-in for that comes with C).
import assert from 'node:assert/strict';
import { after, before } from 'node:test';
import { readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createConnectLink } from '@archie/web/access';
import { openVault } from '@archie/web';
import { sleep, startWorld, tokenIn, until } from './app.js';
import { missing, playIn, scenario, wording } from './pieces.js';

const [KIM, LEE, MAX, LOU] = ['U2', 'U3', 'U4', 'U5'];
const needs = ['G', 'W', 'L', 'L2'];
const here = (p) => !missing([p]).length; // facts and tools are part of it once those pieces are here
const [DELETE, yes] = wording.deleteAccount;
/** What the page sends: the words, and the chat accounts it showed. */
const confirmed = async (browser) => yes((await browser.state()).chats);
const apiKey = (name) => `sk-ant-api03-${name.repeat(12)}`.slice(0, 80);
let w;
let vault;
let kim;
let kimBefore;

playIn(() => w);
before(async () => {
  if (missing(needs).length) return; // nothing here will be played
  w = await startWorld({ people: [KIM, LEE, MAX, LOU].map((u) => `slack:${u}`) });
  vault = openVault({ file: path.join(w.base, 'vault.json'), key: w.secrets.vault });
}, { timeout: 60_000 });
after(() => w?.close(), { timeout: 60_000 });

const one = async (sql, args) => (await w.db.query(sql, args)).rows[0];
const userId = async (user) => (await one('SELECT user_id AS id FROM identities WHERE external_user_id = $1', [user]))?.id;
const saved = async () => Object.keys(JSON.parse(await readFile(path.join(w.base, 'vault.json'), 'utf8').catch((err) => { if (err.code === 'ENOENT') return '{}'; throw err; })));
const dms = (user, expected, from = 0) => w.slack.messages.slice(from).filter((m) => m.channel === `D${user}` && expected.test(m.text));

/** Everything recorded for a person, by exact id. */
async function recorded(user) {
  const id = await userId(user);
  const u = await one('SELECT * FROM users WHERE id = $1', [id]);
  const { rows: bots } = await w.db.query('SELECT disk_id FROM bots WHERE user_id = $1 AND disk_id IS NOT NULL ORDER BY id', [id]);
  const { rows: keys } = await w.db.query('SELECT secret_ref FROM connections WHERE user_id = $1 AND secret_ref IS NOT NULL', [id]);
  return { id, sandbox: u.sandbox_id, bots: bots.map((b) => b.disk_id), profile: u.profile_disk_id, login: u.home_disk_id, keys: keys.map((k) => k.secret_ref) };
}
const atArchil = (r) => [w.archil.fake.sandboxes.has(r.sandbox) && r.sandbox, ...[...r.bots, r.profile, r.login].filter((d) => w.archil.fake.disks.has(d))].filter(Boolean);

/** Rows anywhere in the database with one of these in them: { table: rows }. */
async function rowsWith(...words) {
  const found = {};
  const { rows: tables } = await w.db.query("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'");
  for (const { t } of tables) {
    const rows = (await w.db.query(`SELECT * FROM "${t}"`)).rows.filter((r) => words.some((x) => JSON.stringify(r).includes(`"${x}"`)));
    if (rows.length) found[t] = rows;
  }
  return found;
}

/** What has to stay as it is: what is recorded, at Archil, on the disks and in the vault. */
async function belongings(user) {
  const r = await recorded(user);
  const rows = {};
  for (const t of ['users', 'identities', 'bots', 'connections', 'bot_connections', 'triggers']) {
    const key = t === 'users' ? 'id = $1' : ['bot_connections', 'triggers'].includes(t) ? 'bot_id IN (SELECT id FROM bots WHERE user_id = $1)' : 'user_id = $1';
    rows[t] = (await w.db.query(`SELECT * FROM ${t} WHERE ${key}`, [r.id])).rows.map((x) => JSON.stringify(x)).sort();
  }
  const keys = {};
  for (const k of r.keys) keys[k] = await vault.get(k);
  return { rows, keys, there: atArchil(r) };
}

/** Someone with one of everything: two bots, a schedule, a watch, a saved fact, a connected tool and their own key. */
async function settleIn(user) {
  const browser = await w.signUp(user);
  await w.newBot(user, 'notes', 'Keep my notes');
  await w.newBot(user, 'scout', 'Find things out');
  await w.command(user, wording.schedule('notes', 'daily 09:00', 'Send me the day plan'));
  await w.command(user, wording.watch('scout', w.providers.page.url, 'Tell me the news'));
  if (here('M')) {
    const from = w.slack.messages.length;
    await w.say(user, 'notes run: archie remember-about-user "I am left-handed"', /.*/);
    await w.heard(`D${user}`, /I am left-handed/, { from });
    await w.press(user, 'Save');
    await w.say(user, 'scout what do you know about me', /left-handed/); // really saved
  }
  if (here('C')) {
    await browser.post(...wording.connect);
    await browser.post(...wording.enable('scout'));
  }
  await browser.post('/api/claude/key', { key: apiKey(user) });
  const r = await recorded(user);
  assert.equal(r.bots.length, 2);
  assert.equal(atArchil(r).length, 5, 'a machine and four disks');
  assert.ok(r.keys.length >= (here('C') ? 2 : 1), 'a key of their own, and one for the tool');
  assert.equal((await one('SELECT count(*)::int AS n FROM triggers WHERE bot_id IN (SELECT id FROM bots WHERE user_id = $1)', [r.id])).n, 2);
  // The first look at the page is over, and nothing wakes by itself until a scenario says so.
  await until(() => one("SELECT 1 FROM triggers t JOIN bots b ON b.id = t.bot_id WHERE b.user_id = $1 AND t.kind = 'watch' AND t.last_hash IS NOT NULL AND t.watch_claim IS NULL", [r.id]), 'the first look at the page');
  await w.db.query("UPDATE triggers SET next_run_at = now() + interval '1 day' WHERE bot_id IN (SELECT id FROM bots WHERE user_id = $1)", [r.id]);
  const tools = await one('SELECT count(*)::int AS n FROM bot_connections WHERE bot_id IN (SELECT id FROM bots WHERE user_id = $1)', [r.id]);
  assert.equal(tools.n, here('C') ? 1 : 0, 'the tool is on for one bot');
  return { browser, had: { fact: here('M'), tool: tools.n === 1 }, ...r };
}

/** Nothing is left of them, and they can't get back in with what they had. */
async function nothingLeft(user, { browser, ...r }, oldLink) {
  assert.deepEqual(atArchil(r), []);
  assert.deepEqual(await rowsWith(r.id, user), {});
  assert.deepEqual((await saved()).filter((k) => r.keys.includes(k)), []);
  assert.deepEqual(await browser.state(), { error: 'signed_out' });
  assert.notEqual((await w.browser().try('/api/connect', { token: tokenIn(oldLink) })).status, 200, 'an old link');
}
const linkFor = (user) => createConnectLink(w.db, { origin: w.origin, surface: 'slack', workspaceId: w.slack.teamId, externalUserId: user });
const makeDue = (id) => w.db.query("UPDATE triggers SET next_run_at = now() - interval '1 minute' WHERE bot_id IN (SELECT id FROM bots WHERE user_id = $1)", [id]);

scenario('deleting an account: first, someone else who must not notice', { needs, base: true }, async () => {
  ({ browser: kim } = await settleIn(KIM));
  kimBefore = await belongings(KIM);
});

let lee;
scenario('deleting an account needs the exact words, from the page itself, and only for yourself', { needs, base: true }, async () => {
  lee = await settleIn(LEE);
  const mine = await belongings(LEE);
  const YES = await confirmed(lee.browser);
  const refused = async (body, from) => {
    const r = await lee.browser.try(DELETE, body, from);
    assert.ok(r.status < 500 && r.body?.error, `${JSON.stringify(body)} from ${from ?? 'the page'}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  };
  for (const body of [{}, { confirm: '' }, { confirm: true }, { ...YES, confirm: 'yes' }, { ...YES, confirm: `${YES.confirm}s` },
    { confirm: YES.confirm }, { ...YES, chats: [] }, { ...YES, chats: [...YES.chats, { ...YES.chats[0], id: KIM }] }]) await refused(body);
  await refused(YES, 'https://elsewhere.e2e.test');
  const other = await userId(KIM);
  for (const name of ['id', 'userId', 'user_id']) await refused({ ...YES, [name]: other });
  assert.deepEqual((await w.browser().try(DELETE, YES)).body, { error: 'signed_out' });
  await sleep(2000);
  assert.deepEqual(await belongings(LEE), mine);
  assert.deepEqual(await belongings(KIM), kimBefore);
  await w.say(LEE, 'notes still here', /You said: still here/);
});

scenario('deleting an account goes on after a crash at every step, and leaves nothing', { needs, timeout: 600_000 }, async () => {
  const oldLink = await linkFor(LEE);
  const sure = await confirmed(lee.browser);
  const from = w.slack.messages.length;
  await w.deliver(w.slack.dmFrom(LEE, 'notes take 200 seconds over this'));
  const work = await until(() => [...w.archil.processes.values()].find((p) => p.sandboxId === lee.sandbox && p.handle), 'a bot at work');
  const noDisk = (d) => () => !w.archil.fake.disks.has(d);
  const noRows = (sql, args) => async () => !(await one(sql, args));
  const gone = () => dms(LEE, wording.gone, from).length;
  const steps = [
    ['it was accepted', noRows('SELECT 1 FROM users WHERE id = $1 AND deleting_at IS NULL', [lee.id])],
    ['the machine', () => !w.archil.fake.sandboxes.has(lee.sandbox)],
    ...lee.bots.map((d, i) => [`${i + 1} of the bots' disks`, () => lee.bots.filter((x) => noDisk(x)()).length > i]),
    ['the profile disk', noDisk(lee.profile)],
    ['the login disk', noDisk(lee.login)],
    ['the saved keys', async () => !(await saved()).some((k) => lee.keys.includes(k))],
    ['the account', noRows('SELECT 1 FROM users WHERE id = $1', [lee.id])],
  ];
  for (const [i, [what, done]] of steps.entries()) {
    assert.ok(!(await done()), `${what}: already so before this start, so crashing on it would prove nothing`);
    const crashed = w.crashWhen(done, what);
    crashed.catch(() => {}); // awaited below
    if (i) await w.start().catch((err) => { if (!/ended while starting/.test(err.message)) throw err; }); // it may be that quick
    else await lee.browser.try(DELETE, sure).catch(() => {}); // the app dies before it can answer
    await crashed;
    await w.timePasses();
    if (!i) {
      await makeDue(lee.id);
      assert.equal(await one('SELECT 1 FROM connect_links WHERE external_user_id = $1', [LEE]), undefined, 'their links go at once');
    }
    if (i < steps.length - 1) assert.equal(gone(), 0, `told that it's gone right after ${what}`);
  }
  await w.start();
  await sleep(5000);
  assert.ok(gone() <= 1, 'told at most once');
  assert.ok(work.child.exitCode !== null || work.child.signalCode, 'the bot at work was ended');
  assert.deepEqual(dms(LEE, /woke up|take 200 seconds/, from), [], 'nothing of theirs woke or answered');
  await nothingLeft(LEE, lee, oldLink);
  assert.deepEqual(await belongings(KIM), kimBefore);
  await w.say(KIM, 'notes still here', /You said: still here/);
});

scenario('after deleting an account, writing again starts a new, empty one', { needs }, async () => {
  const browser = await w.signUp(LEE);
  assert.notEqual(await userId(LEE), lee.id);
  assert.deepEqual((await browser.state()).bots, []);
  await w.newBot(LEE, 'notes', 'Start over');
  assert.doesNotMatch((await w.say(LEE, 'notes what do you know about me', /About you/)).text, /left-handed/);
});

scenario('deleting an account finishes after Archil failed 11 times, and loses no key someone else saves', { needs, timeout: 400_000 }, async () => {
  const max = await settleIn(MAX);
  const oldLink = await linkFor(MAX);
  const from = w.slack.messages.length;
  const logFrom = w.log.length;
  // Not waiting out the gaps between tries, nor the two minutes in which an unclear answer from Archil keeps everyone
  // off the machine. Only while nobody is changing anything.
  const fences = new Set(); // one for each try that got no clear answer
  const soon = async () => {
    await w.db.query("UPDATE chores SET not_before = NULL WHERE user_id = $1 AND status = 'queued'", [max.id]);
    const { rows } = await w.db.query('UPDATE user_locks SET busy_until = now() WHERE user_id = $1 AND change_id IS NULL AND busy_until > now() RETURNING busy_id', [max.id]);
    for (const r of rows) fences.add(r.busy_id);
  };
  w.archil.failing.deletes = true;
  try {
    assert.deepEqual(await max.browser.post(DELETE, await confirmed(max.browser)), { deleting: true });
    await until(async () => {
      await soon();
      return (await one("SELECT attempts FROM chores WHERE user_id = $1 AND kind = 'delete_user'", [max.id])).attempts > 11;
    }, 'the 12th try', 200_000);
  } finally { w.archil.failing.deletes = false; }
  assert.ok(w.archil.failing.refused >= 11, `Archil was asked, and failed, ${w.archil.failing.refused} times`);
  assert.ok(fences.size >= 11, `the machine was left alone after ${fences.size} of those tries`);
  assert.equal(dms(MAX, wording.gone, from).length, 0);

  // The worker is stopped halfway through removing Max's key from the file, and then Kim saves one (see preload.mjs).
  const file = path.join(w.base, 'vault.json');
  const steps = async (who) => (await readFile(`${file}.trace`, 'utf8')).split('\n').filter((x) => x.startsWith(who)).length;
  const last = apiKey('kimlast');
  const [byWorker, byOthers] = [await steps('worker rename'), await steps('other rename')];
  await writeFile(`${file}.hold`, '');
  let saving;
  try {
    await until(async () => {
      await soon();
      return await steps('worker rename') > byWorker;
    }, "the worker to be removing Max's keys", 60_000);
    assert.ok((await saved()).some((k) => max.keys.includes(k)), 'not removed yet');
    saving = kim.post('/api/claude/key', { key: last });
    saving.catch(() => {}); // awaited below
    // Either it waits for the worker's lock, or there is none and it's being written now: both overlap with the worker.
    // (Its helper, blocked: /proc/locks doesn't list a lock here once the helper that took it is gone.)
    const lock = await realpath(`${file}.lock`);
    const waits = async () => {
      for (const pid of (await readdir('/proc')).filter((d) => /^\d+$/.test(d))) {
        const [held, at] = await Promise.all([readlink(`/proc/${pid}/fd/3`), readFile(`/proc/${pid}/wchan`, 'utf8')]).catch(() => []); // over already
        if (held === lock && /lock/.test(at)) return true;
      }
      return false;
    };
    await until(async () => await waits() || await steps('other rename') > byOthers, "Kim's key to meet the worker's change", 7000);
    assert.ok((await saved()).some((k) => max.keys.includes(k)), 'the worker is still at it');
  } finally { await rm(`${file}.hold`, { force: true }); }
  await saving;
  await w.heard(`D${MAX}`, wording.gone, { from });
  const keys = await Promise.all((await recorded(KIM)).keys.map((k) => vault.get(k)));
  assert.ok(keys.includes(last), 'the key Kim saved last is there');
  assert.ok(keys.every(Boolean), "and the one for Kim's tool");
  await nothingLeft(MAX, max, oldLink);
  assert.equal(dms(MAX, wording.gone, from).length, 1);
  assert.equal(dms(MAX, wording.slow, from).length, 1, 'told once that it takes longer');
  assert.match(w.log.slice(logFrom), wording.slowLog);
  await w.say(KIM, 'notes still here', /You said: still here/);
});

scenario("deleting an account stops, and removes nothing, if a disk isn't the recorded one", { needs }, async () => {
  const lou = await settleIn(LOU);
  const kims = await belongings(KIM);
  const logFrom = w.log.length;
  const from = w.slack.messages.length;
  w.archil.fake.disks.get(lou.login).name = 'someone-elses-disk'; // the last one to go, so the check has to come first
  await lou.browser.post(DELETE, await confirmed(lou.browser));
  await until(() => wording.mismatchLog.test(w.log.slice(logFrom)), 'a line for the operator');
  await makeDue(lou.id);
  await w.say(LOU, 'notes are you there', wording.deleting);
  await sleep(5000);
  assert.equal(atArchil(lou).length, 5, 'all still there');
  assert.ok((await one('SELECT deleting_at FROM users WHERE id = $1', [lou.id])).deleting_at, 'still locked');
  assert.deepEqual(dms(LOU, /#connect=|woke up|is gone/, from), []);
  assert.deepEqual(await belongings(KIM), kims);
});

// So that it stays visible what the scenarios above haven't had yet.
scenario('the accounts deleted here had a saved fact and a connected tool too', { needs: [...needs, 'M', 'C'] }, async () => {
  assert.deepEqual(lee.had, { fact: true, tool: true }); // checked for each of them in settleIn
});
