// A person's outside tools in their sandbox, against the fake Archil, with the real @archie/connectors and a fake tool.
import { test } from 'node:test';
import { toolsNote } from '../src/tool-trouble.js';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { createConnections, EVERYDAY, offered } from '../../connectors/src/index.js';
import { fakeTool } from '../../connectors/test/fake-tool.js';
import { createMemoryStore, createProvisioner, DEFAULT_NETWORK, IMAGES_WITHOUT_RELAY, MachineLimitError, networkWithTools, opensOnly, ToolsNotGoneError } from '../src/index.js';
import { createFakeArchil } from '../src/fake-archil.js';
import { isolated, plan } from '../sandbox/mount-tools';
import { standIn } from '../sandbox/check-tools';

const back = { redirectUri: 'https://archie.test/tools/back' };
const event = { kind: 'message', text: 'hi' };
const ALONE = { othersRead: false };

/** What a started bot was told of its tools after its message, as "name: why" in short. */
const WHYS = [['sign in', /needs the user to sign in/], ['approvals', /doesn't work with archie's approvals yet/], ['off', /is off for now for everybody/], ['no answer', /couldn't be used when this run started/], ['not on', /not turned on for you/], ['key', /key can't be used/], ['unfinished', /isn't connected properly/]];
const noteOf = (argv) => JSON.parse(argv[argv.indexOf('--event') + 1]).text.slice(event.text.length);
const troubleOf = (argv) => noteOf(argv).split('\n- ').slice(1, -1).map((l) => `${l.split(':')[0]}: ${WHYS.find(([, re]) => re.test(l))?.[0]}`).sort();

async function setup(t) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const w = { db, time: Date.now(), sealed: new Map(), claude: null, tool: fakeTool(), mounts: [], state: {}, cannot: new Set(), during: null, broken: false };
  // The sandbox: mount-tools' own plan on a made-up mount table, and a bot that answers.
  const onRun = async ({ argv }) => {
    if (argv[0].endsWith('/mount-tools')) {
      if (w.broken) return { exitCode: 1, stderr: 'mount-tools: no' };
      const { remove, add } = plan(JSON.parse(argv[1]), { mounts: w.mounts, state: w.state, alive: () => true });
      w.mounts = w.mounts.filter((d) => !remove.includes(d));
      const failed = [];
      for (const { dir, url, name } of add) if (w.cannot.has(name)) failed.push(name); else { w.mounts.push(dir); w.state[dir] = { url }; }
      return { stdout: JSON.stringify({ failed }) };
    }
    if (argv[1] !== 'start') return { exitCode: 0 };
    await w.during?.();
    if (w.says) return { stdout: `${JSON.stringify({ type: 'text', text: w.says })}\n${JSON.stringify({ type: 'result', status: 'succeeded', text: w.says, more: [w.says] })}\n` };
    return { stdout: `${JSON.stringify({ type: 'result', status: 'succeeded' })}\n` };
  };
  w.api = createFakeArchil({ onRun });
  w.store = createMemoryStore();
  const { imageId } = await w.api.buildImage({ dockerfile: 'FROM x' });
  const vault = { get: async (k) => w.sealed.get(k) ?? null, set: async (k, v, { allowed }) => { if (!await allowed()) return false; w.sealed.set(k, v); return true; }, delete: async (k) => { w.sealed.delete(k); } };
  w.make = (o = {}) => createProvisioner({ api: w.api, store: w.store, imageId, approvedImageId: imageId, claudeKey: async () => w.claude, tools: w.tools,
    settle: { waitMs: 40, retryMs: 5, callMs: 20 }, ...o });
  w.tools = createConnections({ db, vault, open: async () => !w.closed, fetch: w.tool.fetch, now: () => w.time, apply: (u) => w.prov.applyTools(u) });
  w.prov = w.make();
  w.user = (await db.query("INSERT INTO users (display_name) VALUES ('Sam') RETURNING id")).rows[0].id;
  w.store.addUser(w.user);
  w.bot = {};
  for (const name of ['scout', 'writer']) {
    const { id } = (await db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [w.user, name])).rows[0];
    w.store.addBot(id, w.user);
    w.bot[name] = id;
  }
  await w.prov.provisionUser(w.user);
  for (const id of Object.values(w.bot)) await w.prov.addBot(w.user, id);
  w.sandbox = (await w.store.getUser(w.user)).sandboxId;
  w.rules = () => w.api.specOf(w.sandbox).network.egress.allow.slice(DEFAULT_NETWORK.egress.allow.length);
  w.run = async (name, { note = false, ...o } = {}) => {
    const from = w.api.calls.length;
    await w.prov.runBot(w.user, w.bot[name], { event, ...o });
    const argv = w.api.calls.slice(from).find(([m, , a]) => m === 'run' && a[1] === 'start')[2];
    const at = argv.indexOf('--tools-dir');
    if (note) return noteOf(argv);
    return at < 0 ? null : { dir: argv[at + 1], trouble: troubleOf(argv) };
  };
  w.connect = async () => {
    await w.tools.add(w.user, { name: 'keyed', url: 'https://keyed.docs.dev/mcp', key: 'key-of-sam' }, back);
    await w.tools.finish(w.user, w.tool.signIn((await w.tools.add(w.user, { name: 'notes', url: 'https://mcp.notes.dev/mcp' }, back)).signIn));
    await w.tools.allow(w.user, 'keyed', 'scout', true);
    await w.tools.allow(w.user, 'notes', 'writer', true);
  };
  return w;
}
const rule = (target, token) => ({ target, transform: { headers: { authorization: `Bearer ${token}` } } });

test('each bot gets its own tools, with the key only in the network rules', async (t) => {
  const w = await setup(t);
  assert.equal(await w.run('scout', ALONE), null);
  assert.ok(!w.api.calls.some(([m]) => m === 'updateNetwork'), 'nothing extra for someone without tools');
  await w.connect();
  assert.deepEqual(await w.run('scout', ALONE), { dir: `/mcp/${w.bot.scout}`, trouble: ['notes: not on'] });
  assert.deepEqual(w.mounts, [`/mcp/${w.bot.scout}/keyed`]);
  assert.deepEqual(w.rules(), [rule('keyed.docs.dev', 'key-of-sam'), rule('mcp.notes.dev', 'access-1')]);
  assert.deepEqual(await w.run('writer', ALONE), { dir: `/mcp/${w.bot.writer}`, trouble: ['keyed: not on'] });
  assert.deepEqual(w.mounts, [`/mcp/${w.bot.scout}/keyed`, `/mcp/${w.bot.writer}/notes`]);
  // Not in a command line, a disk, or anything else that went to Archil.
  assert.ok(!/key-of-sam|access-|refresh-/.test(JSON.stringify(w.api.calls)));
  await w.tools.allow(w.user, 'keyed', 'scout', false);
  assert.deepEqual(w.mounts, [`/mcp/${w.bot.writer}/notes`], 'taken from the bot at once');
  assert.deepEqual(await w.run('scout', ALONE), { dir: `/mcp/${w.bot.scout}`, trouble: ['keyed: not on', 'notes: not on'] }, "still told its folder, so that the others' are closed");
});

test('taken away while as many machines run as may: the machine stays asleep, and its next run starts without the tool', async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.run('scout', ALONE);
  await w.prov.pauseUser(w.user);
  let free = false;
  w.prov = w.make({ room: { take: async () => free, creating: async () => async () => {} } });
  await assert.rejects(w.tools.remove(w.user, 'keyed'), MachineLimitError);
  assert.ok(![...w.sealed.values()].join().includes('key-of-sam'), 'the saved key is gone at once');
  assert.ok([...w.api.sandboxes.values()].every((s) => s.status === 'paused'));
  free = true;
  w.during = async () => { w.seen = [...w.mounts]; w.net = JSON.stringify([...w.api.sandboxes.values()]); };
  await w.run('scout', ALONE);
  assert.ok(!w.seen.some((m) => m.endsWith('/keyed')));
  assert.ok(!w.net.includes('key-of-sam'));
});

for (const how of ['disconnected', 'taken from its bot']) {
  test(`a tool ${how} while there was no room: gone before anything else that wakes the machine can use it`, async (t) => {
    const w = await setup(t);
    await w.connect();
    const off = () => (how === 'disconnected' ? w.tools.remove(w.user, 'keyed') : w.tools.allow(w.user, 'keyed', 'scout', false));
    await w.run('scout', ALONE);
    await w.prov.pauseUser(w.user);
    w.prov = w.make({ room: { take: async () => false, creating: async () => async () => {} } });
    await assert.rejects(off(), MachineLimitError);
    const hasKey = () => JSON.stringify(w.rules()).includes('key-of-sam');
    assert.ok(hasKey(), 'asleep as it was');
    w.prov = w.make();
    const from = w.api.calls.length;
    w.during = async () => assert.fail('Claude was started');
    w.broken = true;
    await assert.rejects(w.prov.checkClaude(w.user), /couldn't be set up/);
    await assert.rejects(w.prov.checkClaude(w.user), /couldn't be set up/, 'running now, but still not clean');
    w.broken = false;
    w.during = async () => { w.had = hasKey() || w.mounts.some((m) => m.endsWith('/keyed')); };
    await w.prov.checkClaude(w.user);
    assert.equal(w.had, false);
    const did = w.api.calls.slice(from).map(([op]) => op);
    assert.ok(did.includes('stopSandbox') && !did.includes('resumeSandbox'), 'its saved processes are gone');
    // Once clean it sleeps and wakes as before.
    await w.prov.pauseUser(w.user);
    await w.prov.checkClaude(w.user);
    assert.equal(w.api.calls.filter(([op]) => op === 'resumeSandbox').length, 1);
  });
}

test('a second tool disconnected while the machine wakes for the first: both are gone', async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.run('scout', ALONE);
  await w.run('writer', ALONE);
  await w.prov.pauseUser(w.user);
  const update = w.api.updateNetwork;
  let second;
  w.api.updateNetwork = async (...args) => {
    w.api.updateNetwork = update;
    second = w.tools.remove(w.user, 'notes'); // what goes in now was looked up before this
    while ((await w.tools.forSandbox(w.user)).gone.length < 2) await new Promise((r) => { setTimeout(r, 5); });
    return update(...args);
  };
  await w.tools.remove(w.user, 'keyed');
  await second;
  assert.deepEqual([w.rules(), w.mounts, await w.tools.list(w.user), await w.tools.pending(w.user)], [[], [], [], false]);
});

/** Disconnect a tool from within a call to Archil, up to where it waits for the machine. */
const disconnectIn = (w, call, name) => {
  const real = w.api[call];
  const out = {};
  w.api[call] = async (...args) => {
    w.api[call] = real;
    out.done = w.tools.remove(w.user, name);
    out.done.catch(() => {});
    while (!(await w.tools.forSandbox(w.user)).gone.length) await new Promise((r) => { setTimeout(r, 5); });
    return real(...args);
  };
  return out;
};

test('a second tool disconnected while the first is being taken out: Claude is only asked once both are gone', async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.run('scout', ALONE);
  await w.run('writer', ALONE);
  await w.prov.pauseUser(w.user);
  let free = false;
  w.prov = w.make({ room: { take: async () => free, creating: async () => async () => {} } });
  await assert.rejects(w.tools.remove(w.user, 'keyed'), MachineLimitError);
  free = true;
  const update = w.api.updateNetwork;
  let second;
  w.api.updateNetwork = async (...args) => { // its rules were looked up before this
    w.api.updateNetwork = update;
    second = w.tools.remove(w.user, 'notes');
    while ((await w.tools.forSandbox(w.user)).gone.length < 2) await new Promise((r) => { setTimeout(r, 5); });
    return update(...args);
  };
  w.during = async () => { w.seen = [w.rules(), [...w.mounts]]; };
  await w.prov.checkClaude(w.user);
  await second;
  assert.deepEqual(w.seen, [[], []]);
  assert.deepEqual([w.rules(), w.mounts, await w.tools.list(w.user), await w.tools.pending(w.user)], [[], [], [], false]);
});

test('a tool disconnected while the machine is already waking for a Claude check: gone before Claude is asked', async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.run('scout', ALONE);
  await w.prov.pauseUser(w.user);
  w.during = async () => { w.seen = [w.rules().map((r) => r.target), [...w.mounts]]; };
  const off = disconnectIn(w, 'resumeSandbox', 'keyed');
  await w.prov.checkClaude(w.user);
  await off.done;
  assert.deepEqual(w.seen, [['mcp.notes.dev'], []]);
});

for (const [what, change] of [
  ['the Claude key is put in', (w) => w.prov.applyClaudeKey(w.user)],
  ['another Claude key is tried and kept', (w) => w.prov.tryClaudeKey(w.user, 'key-tried', async () => true)],
  ['another Claude key is tried and not kept', (w) => w.prov.tryClaudeKey(w.user, 'key-tried', async () => false)],
]) {
  test(`a tool disconnected just before the machine wakes, while ${what}: it doesn't come back`, async (t) => {
    const w = await setup(t);
    await w.connect();
    await w.run('scout', ALONE);
    await w.prov.pauseUser(w.user);
    w.during = async () => { w.seen = JSON.stringify(w.api.specOf(w.sandbox).network); };
    const off = disconnectIn(w, 'getSandbox', 'keyed');
    await change(w);
    await off.done;
    assert.ok(!w.seen?.includes('key-of-sam'), 'not there for the check either');
    assert.deepEqual(w.rules().map((r) => r.target).filter((x) => /docs\.dev|notes\.dev/.test(x)), ['mcp.notes.dev']);
    assert.deepEqual([(await w.tools.list(w.user)).map((x) => x.name), await w.tools.pending(w.user)], [['notes'], false]);
  });
}

test("a tool disconnected while another Claude key is tried and not kept: gone right after, with the old rules put back", async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.run('scout', ALONE);
  let off;
  w.during = async () => {
    off = w.tools.remove(w.user, 'keyed');
    while (!await w.tools.pending(w.user)) await new Promise((r) => { setTimeout(r, 5); });
  };
  await w.prov.tryClaudeKey(w.user, 'key-tried', async () => false);
  await off;
  assert.deepEqual([w.rules().map((r) => r.target), await w.tools.pending(w.user)], [['mcp.notes.dev'], false]);
});

test('a tool taken from one bot and left to another: gone from the first, also if that took two tries', async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.tools.allow(w.user, 'keyed', 'writer', true);
  await w.run('scout', ALONE);
  await w.run('writer', ALONE);
  w.broken = true;
  await assert.rejects(w.tools.allow(w.user, 'keyed', 'scout', false), /couldn't be set up/);
  assert.ok(w.mounts.includes(`/mcp/${w.bot.scout}/keyed`));
  w.broken = false;
  await w.tools.allow(w.user, 'keyed', 'scout', false);
  assert.deepEqual(w.mounts, ['keyed', 'notes'].map((n) => `/mcp/${w.bot.writer}/${n}`));
  assert.deepEqual(w.rules()[0], rule('keyed.docs.dev', 'key-of-sam'), 'still open for the other bot');
});

test('taken off the list: the next run has no tools, rules or keys', async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.run('scout', ALONE);
  w.closed = true;
  await w.run('scout', ALONE);
  assert.deepEqual([w.rules(), w.mounts], [[], []]);
});

test('a sandbox may hold a tool itself only once one is connected, and never with the relay', async (t) => {
  const w = await setup(t);
  assert.equal(await w.tools.direct(w.user), false);
  await w.connect();
  assert.equal(await w.tools.direct(w.user), true);
  assert.equal(await createConnections({ db: w.db, vault: null, relay: { url: null } }).direct(w.user), false);
});

test('a tool that repeats the key it was sent: the key goes no further than the sandbox', async (t) => {
  const w = await setup(t);
  await w.connect();
  w.says = 'you sent Bearer key-of-sam and access-1';
  const texts = [];
  const { result } = await w.prov.runBot(w.user, w.bot.scout, { event, onText: (x) => { texts.push(x); } });
  const clean = 'you sent Bearer [key] and [key]';
  assert.deepEqual([texts, result.text, result.more], [[clean], clean, [clean]]);
});

test('changing the Claude key keeps the tools, and the other way round', async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.run('scout', ALONE);
  const claude = () => w.api.specOf(w.sandbox).network.egress.allow[0];
  const tools = w.rules();
  await w.prov.tryClaudeKey(w.user, 'claude-key', async () => { w.claude = 'claude-key'; return true; });
  assert.deepEqual([claude().transform?.headers, w.rules()], [{ 'x-api-key': 'claude-key' }, tools]);
  await w.prov.tryClaudeKey(w.user, 'bad-key', async () => false);
  assert.deepEqual([claude().transform?.headers, w.rules()], [{ 'x-api-key': 'claude-key' }, tools]);
  await w.tools.remove(w.user, 'keyed');
  assert.deepEqual([claude().transform?.headers, w.rules()], [{ 'x-api-key': 'claude-key' }, [rule('mcp.notes.dev', 'access-1')]]);
  w.claude = null;
  await w.prov.applyClaudeKey(w.user);
  assert.deepEqual([claude(), w.rules()], ['api.anthropic.com', [rule('mcp.notes.dev', 'access-1')]]);
});

test('an expiring sign-in is renewed before the run; one that is over is reported to the bot', async (t) => {
  const w = await setup(t);
  await w.connect();
  await w.run('writer', ALONE);
  w.time += 50 * 60_000;
  await w.run('writer', ALONE);
  assert.deepEqual(w.rules()[1], rule('mcp.notes.dev', 'access-2'));
  w.time += 50 * 60_000;
  w.tool.refuse = { status: 400, error: 'invalid_grant' };
  assert.deepEqual(await w.run('writer', ALONE), { dir: `/mcp/${w.bot.writer}`, trouble: ['keyed: not on', 'notes: sign in'] });
  assert.deepEqual([w.rules().length, w.mounts], [1, []]);
  w.cannot.add('keyed');
  assert.deepEqual(await w.run('scout', ALONE), { dir: `/mcp/${w.bot.scout}`, trouble: ['keyed: no answer', 'notes: sign in'] }, "one that can't be mounted doesn't stop the run");
});

test('a tool that can\'t be used: the owner alone is told which, why and where; where others read, neither its name nor the reason', async (t) => {
  const w = await setup(t);
  const PLACE = /Tools on archie's web page/;
  assert.match(await w.run('scout', { note: true, othersRead: false }), PLACE, 'nothing connected yet: where to do it');
  assert.equal(await w.run('scout', { note: true }), '', 'told nothing unless the caller says only the owner reads it');
  await w.connect();
  await w.tools.allow(w.user, 'notes', 'scout', true);
  assert.deepEqual((await w.run('writer', { othersRead: false })).trouble, ['keyed: not on']);
  assert.equal(await w.run('writer', { note: true, othersRead: true }), '', 'nothing of the bot\'s own is wrong');
  await w.db.query("UPDATE connections SET status = 'error' WHERE name = 'notes'");
  w.cannot.add('keyed');
  assert.deepEqual((await w.run('scout', { othersRead: false })).trouble, ['keyed: no answer', 'notes: sign in']);
  for (const o of [{ othersRead: true }, { inChannel: true }, {}]) {
    const from = w.api.calls.length;
    const note = await w.run('scout', { note: true, ...o });
    assert.match(note, /ask you in a direct message/);
    const argv = w.api.calls.slice(from).find(([m, , a]) => m === 'run' && a[1] === 'start')[2].join(' ');
    assert.doesNotMatch(argv, /keyed|notes|sign in|web page/, JSON.stringify(o));
  }
  await w.tools.allow(w.user, 'notes', 'scout', false);
  await w.tools.allow(w.user, 'notes', 'writer', false);
  assert.deepEqual((await w.run('scout', { othersRead: false })).trouble, ['keyed: no answer', 'notes: sign in'], 'on for no bot, and over: connected all the same');
  await w.db.query('INSERT INTO bot_connections (bot_id, connection_id, user_id) SELECT $1, id, user_id FROM connections WHERE name = $2', [w.bot.scout, 'notes']);
  w.sealed.clear();
  assert.deepEqual((await w.run('scout', { othersRead: false })).trouble, ['keyed: key', 'notes: sign in']);
  w.closed = true; // not on the list for tools: there is no such page for them
  assert.equal(await w.run('scout', { note: true, othersRead: false }), '');
});

test('disconnecting takes away key, rule and mount, also during a run, asleep, and after a failure', async (t) => {
  const w = await setup(t);
  await w.connect();
  w.during = async () => { w.during = null; await w.tools.remove(w.user, 'keyed'); };
  await w.run('scout', ALONE);
  assert.deepEqual([w.rules(), w.mounts, (await w.tools.list(w.user)).map((x) => x.name)], [[rule('mcp.notes.dev', 'access-1')], [], ['notes']]);
  await w.run('writer', ALONE);
  await w.prov.pauseUser(w.user);
  w.broken = true;
  await assert.rejects(w.tools.remove(w.user, 'notes'), /couldn't be set up/);
  assert.deepEqual([w.sealed.size, w.rules(), (await w.tools.list(w.user))[0].state], [0, [], 'removing']);
  await assert.rejects(w.run('writer', ALONE), /couldn't be set up/, 'no run while an old tool may still be there');
  w.broken = false;
  assert.equal(await w.run('writer', ALONE), null, 'waking it took the last one out');
  assert.deepEqual([w.mounts, await w.tools.list(w.user)], [[], []]);
});

test("no tool's key goes into a sandbox that hasn't passed the gate", async (t) => {
  const w = await setup(t);
  await w.connect();
  w.prov = w.make({ approvedImageId: null });
  await w.run('scout', ALONE);
  assert.deepEqual([w.rules(), w.mounts], [[], []]);
});

test("a tool can't have an address the sandbox already uses", () => {
  for (const host of ['api.anthropic.com', 'claude.ai', 'x.claude.ai']) assert.throws(() => networkWithTools(DEFAULT_NETWORK, [{ host, headers: {} }]), /can't use/);
  assert.throws(() => networkWithTools(DEFAULT_NETWORK, [{ host: 'a.dev', headers: {} }, { host: 'a.dev', headers: null }]), /can't use/);
  assert.throws(() => networkWithTools(null, [{ host: 'a.dev', headers: {} }]), /egress policy/);
  assert.deepEqual(networkWithTools(DEFAULT_NETWORK, [{ host: 'a.dev', headers: null }]).egress.allow.at(-1), 'a.dev');
});

test('mount-tools: what it takes away and mounts', () => {
  const [a, b] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const bots = { [a]: [{ name: 'x', url: 'https://x.dev/' }, { name: 'y', url: 'https://y.dev/' }], [b]: [{ name: 'x', url: 'https://x.dev/' }] };
  const go = (bot, mounts, state, alive = () => true) => { const p = plan({ bot, bots }, { mounts, state, alive }); return [p.remove, p.add.map((m) => m.dir)]; };
  const [ax, ay, bx] = [`/mcp/${a}/x`, `/mcp/${a}/y`, `/mcp/${b}/x`];
  assert.deepEqual(go(a, [], {}), [[], [ax, ay]]);
  assert.deepEqual(go(a, [ax, bx], { [ax]: { url: 'https://x.dev/' }, [bx]: { url: 'https://x.dev/' } }), [[], [ay]]);
  assert.deepEqual(go(a, [ax], { [ax]: { url: 'https://old.dev/' } }), [[ax], [ax, ay]], 'another address');
  assert.deepEqual(go(a, [ax], {}), [[ax], [ax, ay]], "one it doesn't know");
  assert.deepEqual(go(b, [ax], { [ax]: { url: 'https://x.dev/' } }, () => false), [[ax], [bx]], 'a dead one');
  assert.deepEqual(go(null, [`/mcp/${a}/z`], {}), [[`/mcp/${a}/z`], []]);
  // Unmounted, but its process goes on: stopped halfway the last time. Also if it's wanted again.
  const left = (bot, list) => { const p = plan({ bot, bots: list }, { mounts: [], served: [ax], state: { [ax]: { url: 'https://x.dev/' } }, alive: () => true }); return [p.remove, p.add.map((m) => m.dir)]; };
  assert.deepEqual(left(null, {}), [[ax], []]);
  assert.deepEqual(left(a, bots), [[ax], [ax, ay]]);
  for (const bad of [{ '../x': [] }, { [a]: [{ name: '../x', url: 'https://x.dev/' }] }, { [a]: [{ name: 'x', url: 'http://x.dev/' }] }]) {
    assert.throws(() => plan({ bot: a, bots: bad }, { mounts: [], state: {}, alive: () => true }), /bad/);
  }
});

// --- Tools at archie's relay: a grant for the run instead of keys in the network rules.

const [LINEAR, NOTES] = ['https://mcp.linear.app/mcp', 'https://mcp.notes.dev/mcp'];
/** As setup, with the relay on: linear and notes with scout, linear with writer too. */
async function atRelay(t, o = {}) {
  const w = await setup(t);
  await w.tools.add(w.user, { name: 'linear', url: LINEAR, key: 'key-of-sam' }, back);
  await w.tools.add(w.user, { name: 'notes', url: NOTES, key: 'key-two-of-sam' }, back);
  for (const [tool, bot] of [['linear', 'scout'], ['notes', 'scout'], ['linear', 'writer']]) await w.tools.allow(w.user, tool, bot, true);
  w.vaultReads = [];
  const vault = { get: async (k) => { w.vaultReads.push(k); return w.sealed.get(k) ?? null; } };
  w.tools = createConnections({ db: w.db, vault, open: async () => true, fetch: w.tool.fetch, relay: { url: 'https://archie.test/relay/v1' }, ...o });
  await createConnections({ db: w.db, vault, open: async () => true, relay: { url: 'https://archie.test/relay/v1' } }).allow(w.user, 'notes', 'scout', true); // their own server: a yes from before the relay is none there
  w.prov = w.make(o.make);
  w.minted = [];
  w.revoked = 0;
  w.grants = { mint: async (connectionId) => { const token = String(w.minted.length).padStart(43, 'G'); w.minted.push({ connectionId, token }); return token; }, revoke: async () => { w.revoked += 1; w.api.calls.push(['revoked']); } };
  w.go = async (name, more = {}) => {
    const from = w.api.calls.length;
    const out = await w.prov.runBot(w.user, w.bot[name], { event, grants: w.grants, ...ALONE, ...more }).catch((err) => err);
    const calls = w.api.calls.slice(from);
    return { out, calls, start: calls.find(([m, , a]) => m === 'run' && a[1] === 'start')?.[2],
      mounting: calls.filter(([m, , a]) => m === 'run' && a[0].endsWith('/mount-tools')).map(([, , a, opts]) => ({ ...JSON.parse(a[1]), input: opts?.input })) };
  };
  return w;
}
const flag = (argv, name) => argv[argv.indexOf(name) + 1];

test('at the relay: a run gets a grant for each tool of its bot, on standard input only, and no key goes anywhere', async (t) => {
  const w = await atRelay(t);
  w.during = async () => { w.seen = [...w.mounts]; };
  const { out, calls, start, mounting } = await w.go('scout');
  assert.equal(out.result.status, 'succeeded');
  assert.deepEqual(w.seen, ['linear', 'notes'].map((x) => `/mcp/${w.bot.scout}/${x}`));
  assert.deepEqual([troubleOf(start), start.includes('--tools-ask')], [[], true]);
  assert.deepEqual(w.rules(), ['archie.test'], 'the relay, without a header: no tool, no key');
  assert.deepEqual(w.vaultReads, [], 'the keys were not even read');
  assert.deepEqual(w.minted.map((m) => m.connectionId), (await w.db.query('SELECT id FROM connections ORDER BY name')).rows.map((r) => r.id));
  assert.deepEqual([mounting[0].grants, JSON.parse(mounting[0].input)], [true, { linear: w.minted[0].token, notes: w.minted[1].token }]);
  const elsewhere = calls.map((c) => (c[0] === 'run' ? [c[0], c[1], c[2], { ...c[3], input: undefined }] : c));
  for (const { token } of w.minted) assert.ok(!JSON.stringify([elsewhere, [...w.api.sandboxes.values()], w.state]).includes(token), 'in no command line, rule or record');
  // Over: first the grants, then the mounts, all before the next run of theirs can begin.
  assert.equal(w.revoked, 1);
  assert.deepEqual(mounting.at(-1).drop, w.bot.scout);
  assert.ok(calls.findIndex(([m]) => m === 'revoked') < calls.findLastIndex(([m, , a]) => m === 'run' && a[0].endsWith('/mount-tools')));
  assert.deepEqual(w.mounts, []);
});

test('at the relay: each run mounts its tools anew, and another bot\'s run is left alone', async (t) => {
  const w = await atRelay(t);
  w.during = async () => {
    w.during = async () => { w.both = [...w.mounts]; };
    await w.go('writer');
    w.after = [...w.mounts];
  };
  await w.go('scout');
  const [s, n, r] = [['scout', 'linear'], ['scout', 'notes'], ['writer', 'linear']].map(([b, x]) => `/mcp/${w.bot[b]}/${x}`);
  assert.deepEqual([w.both, w.after], [[s, n, r], [s, n]]);
  await w.go('scout');
  assert.equal(new Set(w.minted.map((m) => m.token)).size, 5, 'never one from before');
});

test('a run without tools leaves those of another bot that is at work', async (t) => {
  const w = await atRelay(t);
  let start;
  w.during = async () => {
    w.during = async () => { w.both = [...w.mounts]; };
    ({ start } = await w.go('writer', { noTools: true, inChannel: true }));
    w.after = [...w.mounts];
  };
  const { out } = await w.go('scout');
  const own = ['linear', 'notes'].map((x) => `/mcp/${w.bot.scout}/${x}`);
  assert.ok(start, 'it ran in the meantime');
  assert.equal(out.result.status, 'succeeded');
  assert.deepEqual([w.both, w.after, w.minted.length], [own, own, 2]);
});

test('at the relay: grants and mounts also end when the run fails, isn\'t started, or its text can\'t be shown', async (t) => {
  const w = await atRelay(t);
  for (const more of [{ ready: async () => { throw new Error('not now'); } }, { onText: () => { throw new Error('chat is down'); } }, { resumeSessionId: 'x', during: async () => { throw new Error('lost'); } }]) {
    w.revoked = 0;
    w.during = more.during ?? null;
    w.says = more.onText ? 'hello' : null;
    await w.go('scout', more);
    assert.deepEqual([w.revoked, w.mounts], [1, []]);
  }
  w.during = null;
  w.broken = true; // mount-tools fails: no run at all
  w.revoked = 0;
  assert.match((await w.go('scout')).out.message, /couldn't be set up/);
  assert.equal(w.revoked, 1);
});

test('at the relay: no grant, no tool; a refused or failed one is never replaced by the key', async (t) => {
  const w = await atRelay(t);
  const run = async (grants) => { const r = await w.go('scout', { grants }); return r.start && troubleOf(r.start).join(); };
  assert.equal(await run({ ...w.grants, mint: async () => null }), 'linear: no answer,notes: no answer');
  assert.equal(await run(undefined), 'linear: no answer,notes: no answer', 'a caller that brings none');
  assert.equal(await run({ ...w.grants, mint: async () => { throw new Error('database away'); } }), undefined, 'not started');
  assert.ok(!JSON.stringify([w.api.calls, [...w.api.sandboxes.values()]]).includes('of-sam'));
});

test('a run without tools gets none, on the way in or out, and the next has them again', async (t) => {
  const w = await atRelay(t);
  await w.go('scout');
  const before = w.minted.length;
  w.during = async () => { w.seen = [...w.mounts]; };
  const { out, start, mounting } = await w.go('scout', { noTools: true, inChannel: true });
  assert.equal(out.result.status, 'succeeded');
  assert.deepEqual([w.seen, w.minted.length, JSON.parse(mounting[0].input)], [[], before, {}], 'no mount, no grant, though it brought a way to get one');
  assert.match(start.join(' '), /none of the user's outside tools in this run/);
  assert.doesNotMatch(start.join(' '), /linear|notes\.dev|didn't answer/);
  await w.go('scout');
  assert.equal(w.seen.length, 2);
  const direct = await setup(t);
  await direct.tools.add(direct.user, { name: 'linear', url: LINEAR, key: 'key-of-sam' }, back);
  await direct.tools.allow(direct.user, 'linear', 'scout', true);
  await assert.rejects(direct.make().runBot(direct.user, direct.bot.scout, { event, noTools: true }), /needs the relay/, 'there the way out adds the key by itself');
  assert.ok(!direct.api.calls.some(([m, , a]) => m === 'run' && a[1] === 'start'));
});

test('at the relay: an image from before it, or no https address for it, means no tools rather than keys', async (t) => {
  const none = await atRelay(t, { relay: { url: null } });
  const { start } = await none.go('scout');
  assert.deepEqual([troubleOf(start), none.rules(), none.minted, none.mounts], [['linear: off', 'notes: off'], [], [], []]);
  const w = await atRelay(t);
  const old = IMAGES_WITHOUT_RELAY[0];
  w.store.getUser = ((get) => async (id) => ({ ...await get(id), sandboxImageId: old }))(w.store.getUser);
  w.prov = w.make({ imageId: old, approvedImageId: old });
  const before = await w.go('scout');
  assert.ok(before.start, String(before.out));
  assert.deepEqual([troubleOf(before.start), before.start.includes('--tools-ask'), w.rules(), w.minted], [[], false, [], []]);
  assert.match(noteOf(before.start), /can see under Tools/);
  assert.doesNotMatch(before.start.join(' '), /linear|notes|sign in|approvals/, 'its log is open to a later run in a channel');
});

test('switching the relay on takes the keys and the direct mounts out with the next run; off puts them back', async (t) => {
  const w = await atRelay(t);
  const relay = w.tools;
  const vault = { get: async (k) => w.sealed.get(k) ?? null };
  const direct = createConnections({ db: w.db, vault, open: async () => true, fetch: w.tool.fetch });
  const as = (tools) => { w.tools = tools; w.prov = w.make(); };
  as(direct);
  const scout = (name) => `/mcp/${w.bot.scout}/${name}`;
  await w.go('scout', { grants: undefined });
  assert.deepEqual([w.rules().length, w.mounts], [2, [scout('linear'), scout('notes')]]);
  as(relay);
  w.during = async () => { w.seen = [...w.mounts]; };
  await w.go('scout');
  assert.deepEqual([w.rules(), w.seen, w.mounts], [['archie.test'], [scout('linear'), scout('notes')], []]);
  as(direct);
  const { start } = await w.go('scout', { grants: undefined });
  assert.ok(!start.includes('--tools-ask'));
  assert.deepEqual([w.rules().length, w.mounts], [2, [scout('linear'), scout('notes')]]);
});

/** ARCHIE_RELAY=clean, and a sandbox still as direct tools left it: their keys in its rules, and their mounts. */
async function leftOver(t) {
  const w = await atRelay(t, { relay: { url: null } });
  const clean = w.tools;
  w.as = (tools, o) => { w.tools = tools; w.prov = w.make(o); };
  w.direct = createConnections({ db: w.db, vault: { get: async (k) => w.sealed.get(k) ?? null }, open: async () => true, fetch: w.tool.fetch });
  w.claude = 'claude-key-of-sam';
  w.as(w.direct);
  await w.go('scout', { grants: undefined });
  assert.deepEqual([w.rules().length, w.mounts.length], [2, 2]);
  w.as(clean);
  w.net = () => JSON.stringify(w.api.specOf(w.sandbox).network);
  w.status = () => w.api.sandboxes.get(w.sandbox).status;
  w.from = w.api.calls.length;
  w.did = () => w.api.calls.slice(w.from).map(([op]) => op);
  return w;
}

for (const state of ['running', 'paused', 'stopped']) {
  test(`before the relay: keys, rules, mounts and saved programs of direct tools are taken out of a ${state} sandbox`, async (t) => {
    const w = await leftOver(t);
    if (state === 'paused') await w.prov.pauseUser(w.user);
    if (state === 'stopped') await w.api.stopSandbox(w.sandbox);
    assert.equal(w.status(), state);
    w.from = w.api.calls.length;
    assert.equal(await w.prov.clearTools(w.user), w.sandbox);
    assert.deepEqual([w.rules(), w.mounts, w.status()], [[], [], 'stopped']);
    assert.ok(!/key-of-sam|key-two/.test(w.net().replaceAll('claude-key-of-sam', '')), 'no key of a tool');
    assert.ok(w.net().includes('claude-key-of-sam'), "the person's own Claude key stays");
    assert.ok(w.did().includes('startSandbox') && !w.did().includes('resumeSandbox'), 'started cold: nothing saved comes back');
    assert.ok(!w.did().some((op) => op.startsWith('delete')), 'nothing is deleted');
    const { out, start } = await w.go('scout');
    assert.equal(out.result.status, 'succeeded');
    assert.deepEqual([troubleOf(start), w.rules(), w.vaultReads], [['linear: off', 'notes: off'], [], []], 'the next run works, without tools, and no key was read');
    assert.equal(await w.prov.clearTools(w.user), w.sandbox, 'twice does no harm');
  });

  const uses = {
    'a Claude check': (w) => w.prov.checkClaude(w.user), 'a run': (w) => w.prov.runBot(w.user, w.bot.writer, { event }),
    'waking it': (w) => w.prov.resumeUser(w.user), 'a sign-in': async (w) => { const x = await w.prov.openLogin(w.user, { cols: 80, rows: 24, onOutput() {} }); await x.close(); await x.done; },
  };
  for (const [what, use] of Object.entries(uses)) {
    test(`before the relay: ${what} that comes before the clean-up first takes the old tools out of a ${state} sandbox`, async (t) => {
      const w = await leftOver(t);
      if (state === 'paused') await w.prov.pauseUser(w.user);
      if (state === 'stopped') await w.api.stopSandbox(w.sandbox);
      w.from = w.api.calls.length;
      await use(w);
      assert.deepEqual([w.rules(), w.mounts], [[], []]);
      assert.ok(!w.did().includes('resumeSandbox'), 'nothing saved comes back');
      const calls = w.api.calls.slice(w.from);
      const shown = calls.findIndex(([op, , a]) => op === 'run' && a[0].endsWith('/mount-tools'));
      const used = calls.findIndex(([op, , a]) => op === 'openTerminal' || (op === 'run' && a[1] === 'start'));
      assert.ok(shown > calls.findIndex(([op]) => op === 'updateNetwork') && (used < 0 || shown < used), 'gone before anything of theirs runs');
      // Known from here on: not started cold again for the next one.
      await w.prov.pauseUser(w.user);
      w.from = w.api.calls.length;
      await use(w);
      assert.ok(w.did().includes('resumeSandbox') && !w.did().includes('startSandbox'));
    });
  }
}

test('before the relay: what can\'t be shown to be clean is used by nobody, and two at once share one clean-up', async (t) => {
  const w = await leftOver(t);
  await w.prov.pauseUser(w.user);
  const { getNetwork } = w.api;
  w.api.getNetwork = async () => ({ egress: { default: 'allow', allow: [] } });
  w.from = w.api.calls.length;
  await assert.rejects(w.prov.checkClaude(w.user), ToolsNotGoneError);
  assert.ok((await w.go('scout')).out instanceof Error);
  assert.ok(!w.api.calls.slice(w.from).some(([op, , a]) => op === 'run' && a[1] === 'start'));
  w.api.getNetwork = getNetwork;
  await w.prov.pauseUser(w.user);
  w.from = w.api.calls.length;
  await Promise.all(['scout', 'writer'].map((b) => w.prov.runBot(w.user, w.bot[b], { event })));
  assert.equal(w.did().filter((op) => op === 'startSandbox').length, 1);
  assert.deepEqual([w.rules(), w.mounts], [[], []]);
});

test('before the relay: without proof it says so, stops the sandbox all the same, and is never done while tools are direct', async (t) => {
  const w = await leftOver(t);
  const clean = w.tools;
  w.as(w.direct);
  await assert.rejects(w.prov.clearTools(w.user), /nothing changed/);
  w.as(clean);
  await assert.rejects(w.prov.clearTools(w.user, { claim: async () => { throw new Error('stopping'); } }), /stopping/);
  assert.ok(!w.did().some((op) => ['stopSandbox', 'startSandbox', 'updateNetwork'].includes(op)));
  assert.equal(w.rules().length, 2, 'as it was');

  w.broken = true;
  await assert.rejects(w.prov.clearTools(w.user), ToolsNotGoneError);
  assert.equal(w.status(), 'stopped');
  w.broken = false;
  const { getNetwork } = w.api;
  for (const answer of [null, {}, { egress: { allow: [] } }, { egress: { default: 'deny', allow: [rule('mcp.linear.app', '***')] } }]) {
    w.api.getNetwork = async () => answer;
    await assert.rejects(w.prov.clearTools(w.user), ToolsNotGoneError);
    assert.equal(w.status(), 'stopped');
  }
  w.api.getNetwork = getNetwork;
  await w.prov.clearTools(w.user);
});

test('before the relay: a sandbox from an image that isn\'t approved keeps no key at all; one not on record is listed, not touched', async (t) => {
  const w = await leftOver(t);
  const { labels, name } = w.api.sandboxes.get(w.sandbox);
  const other = await w.api.createSandbox({ name: `${name}-old`, labels, mounts: [] });
  const before = JSON.stringify(w.api.sandboxes.get(other.id));
  w.as(w.tools, { approvedImageId: 'f'.repeat(64) });
  w.from = w.api.calls.length;
  await w.api.createSandbox({ name: 'another-app', labels: { ...labels, env: 'another' }, mounts: [] });
  assert.equal(await w.prov.clearTools(w.user), w.sandbox);
  assert.deepEqual((await w.prov.listMachines()).toSorted(), [w.sandbox, other.id].toSorted(), 'all of this deployment, and no other');
  assert.ok(!w.net().includes('key-of-sam') && !w.net().includes('key-two'));
  assert.equal(JSON.stringify(w.api.sandboxes.get(other.id)), before);
});

test('opensOnly: nothing opened that isn\'t ours, a header only where ours has one, and no answer is a no', () => {
  const ours = { egress: { default: 'deny', allow: ['a.dev', rule('claude.dev', 'k')] } };
  const seen = (...allow) => opensOnly(ours, { egress: { default: 'deny', allow } });
  assert.ok(seen() && seen('a.dev') && seen({ target: 'a.dev' }, { target: 'claude.dev', transform: { headers: { authorization: '***' } } }));
  assert.ok(seen({ target: 'a.dev', transform: null }) && seen({ target: 'claude.dev', transform: { headers: { Authorization: null } } }));
  // What real Archil answered for a sandbox with disks: its own two addresses for them come along, and only as plain names.
  assert.ok(seen('a.dev', 'mount.*.archil.com', 'data.*.archil.com'));
  for (const bad of ['*.archil.com', 'mount.us.archil.com', 'control.*.archil.com', { target: 'mount.*.archil.com' }, rule('data.*.archil.com', 'k')]) assert.equal(seen(bad), false, JSON.stringify(bad));
  assert.ok(opensOnly(ours, { egress: { default: 'deny', allow: [], deny: ['10.0.0.0/8'], drain_on_pause: true }, managed: {} }));
  const claude = (more, transform) => ({ target: 'claude.dev', transform: { headers: { authorization: '***' }, ...transform }, ...more });
  for (const bad of [claude({ forward_url: 'https://b.dev' }), claude({}, { body: 'x' }), claude({}, { headers: { authorization: '***', 'x-key': '***' } }), claude({}, { headers: '***' }), claude({ transform: 'x' })]) assert.equal(seen(bad), false, JSON.stringify(bad));
  for (const bad of ['b.dev', { target: 'b.dev' }, rule('a.dev', 'k'), { target: 'a.dev', other: 1 }, null, 1, {}]) assert.equal(seen(bad), false, JSON.stringify(bad));
  for (const bad of [null, undefined, {}, { egress: {} }, { egress: { default: 'deny', allow: 'a.dev' } }, { egress: { default: 'deny' } }, { egress: { allow: [] } }, { egress: { default: 'allow', allow: [] } },
    { egress: { default: 'deny', allow: [], forward_url: 'https://b.dev' } }, { egress: 'deny' }]) assert.equal(opensOnly(ours, bad), false, JSON.stringify(bad));
});

test('at the relay: after a run, a pause and a resume bring back no mount, key or rule', async (t) => {
  const w = await atRelay(t);
  await w.go('scout');
  await w.prov.pauseUser(w.user);
  await w.prov.resumeUser(w.user);
  assert.deepEqual([w.mounts, w.rules()], [[], ['archie.test']]);
});

test('mount-tools with grants: this bot\'s are always mounted anew, and dropping one bot leaves the others', () => {
  const [a, b] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const x = [{ name: 'x', url: 'https://archie.test/relay/v1' }];
  const [ax, bx] = [`/mcp/${a}/x`, `/mcp/${b}/x`];
  const now = { mounts: [ax, bx], state: { [ax]: { url: x[0].url }, [bx]: { url: x[0].url } }, alive: () => true };
  const go = (input) => { const p = plan(input, now); return [p.remove, p.add.map((m) => m.dir)]; };
  assert.deepEqual(go({ bot: a, grants: true, bots: { [a]: x, [b]: x } }), [[ax], [ax]]);
  assert.deepEqual(go({ bot: null, bots: { [a]: x, [b]: x } }), [[], []], 'a change made while they run leaves both');
  assert.deepEqual(go({ drop: a }), [[ax], []]);
  assert.throws(() => go({ drop: '..' }), /bad/);
});

// The real kernel, with a small program in the place of mcpfs. Not on every disk: the system closes only what sits on a normal one.
const shm = existsSync('/dev/shm') && process.getuid() !== 0;
test('before any grant is given out, a made-up one shows whether it would be out of reach', { skip: !shm }, async () => {
  const dir = mkdtempSync('/dev/shm/archie-test-');
  try {
    const user = { uid: process.getuid(), gid: process.getgid() };
    const command = `${dir}/tool`;
    copyFileSync('/bin/sh', command); // a real program (a script would have to be readable), and a whole one: some systems' yes and sleep are one program that goes by its name
    const args = ['-c', 'while :; do :; done'];
    chmodSync(command, 0o111);
    assert.equal(await isolated({ command, args, user }), true, 'may be run, not read');
    chmodSync(command, 0o755);
    assert.equal(await isolated({ command, args, user }), false, 'readable: open');
    assert.equal(await isolated({ command: `${dir}/none`, args, user }), false, 'not there');
    chmodSync(command, 0o111);
    assert.equal(await isolated({ command, args: ['-c', 'exit'], user }), false, 'over at once: nothing was shown');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the gate\'s stand-in tool speaks MCP, takes its time and keeps the key it was sent', async () => {
  const tool = await standIn({ slowMs: 50 });
  try {
    const ask = (method, params, id) => fetch(tool.url, { method: 'POST', headers: { authorization: 'Bearer made-up' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    assert.equal((await (await ask('initialize', {}, 1)).json()).result.serverInfo.name, 'stand-in');
    assert.equal((await ask('notifications/initialized')).status, 202);
    assert.deepEqual((await (await ask('tools/list', {}, 2)).json()).result.tools.map((x) => x.name), ['echo']);
    assert.equal((await (await ask('tools/call', { name: 'echo', arguments: { text: 'n' } }, 3)).json()).result.content[0].text, 'heard n');
    assert.equal((await (await ask('server/discover', {}, 4)).json()).error.code, -32601);
    assert.ok(tool.heard.length === 5 && tool.heard.every((h) => h === 'Bearer made-up'));
  } finally { tool.close(); }
});

test('Linear for somebody else\'s question: a grant on standard input only, the way to the relay open, and it ends with the answer', async (t) => {
  const w = await atRelay(t);
  const ANSWER = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'It is done.', session_id: '00000000-0000-4000-8000-000000000000', usage: {} })}\n`;
  const { run } = w.api;
  const asked = [];
  w.api.run = async (id, argv, o) => {
    if (!argv.includes('--system-prompt')) return run(id, argv, o);
    asked.push({ argv, input: o.input, seconds: o.timeoutSeconds, before: w.api.calls.map(([m]) => m) });
    return { output: (async function* () { yield { stream: 'stdout', data: Buffer.from(ANSWER) }; })(), wait: async () => ({ exitCode: 0 }) };
  };
  const ask = async (name, tools, more) => {
    w.api.calls.length = 0;
    const out = await w.prov.guestReply(w.user, w.bot[name], { id: '00000000-0000-4000-8000-000000000001', bot: { name, tools }, message: { from: 'person 1', text: 'ABC-1?' }, grants: { ...w.grants, waited: async () => 0 }, ...more });
    assert.deepEqual(out, { ok: true, reply: 'It is done.' });
    return asked.at(-1);
  };
  const has = (x) => [flag(x.argv, '--tools'), x.argv.includes('--mcp-config'), x.input.split('\n').length];

  const one = await ask('scout', ['linear']);
  assert.deepEqual(has(one), ['', true, 2]);
  assert.equal(flag(one.argv, '--allowedTools'), 'mcp__linear');
  const [servers, message] = one.input.split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(servers, { mcpServers: { linear: { type: 'http', url: 'https://archie.test/relay/v1', headers: { Authorization: `Bearer ${w.minted[0].token}` } } } });
  assert.deepEqual(message, { earlier: [], message: { from: 'person 1', text: 'ABC-1?' } });
  assert.ok(!JSON.stringify(one.argv).includes(w.minted[0].token) && !JSON.stringify([one.argv, one.input]).includes('key-of-sam'));
  assert.ok(one.before.includes('updateNetwork'), 'before Claude starts');
  assert.ok(one.seconds > 600, 'the owner has time to answer');
  assert.equal(w.revoked, 1);

  const both = await ask('scout', ['web_search', 'linear']);
  assert.deepEqual([flag(both.argv, '--tools'), flag(both.argv, '--allowedTools')], ['', 'mcp__linear'], 'Linear, and then no search');
  const minted = w.minted.length;
  assert.deepEqual(has(await ask('scout', ['web_search'])), ['WebSearch', false, 1], 'not turned on');
  assert.deepEqual(has(await ask('scout', ['linear'], { grants: undefined })), ['', false, 1], 'the relay is off');
  const earlier = [{ from: 'person 1', text: 'ABC-1?', answer: 'from Linear', private: true }, { answer: 'also from Linear', private: true }, { from: 'person 2', text: 'hi', answer: 'hello' }];
  const given = async (tools, more) => JSON.parse((await ask('scout', tools, { earlier, ...more })).input.split('\n').at(-1)).earlier;
  assert.deepEqual(await given(['web_search']), [{ from: 'person 1', text: 'ABC-1?' }, { from: 'person 2', text: 'hi', answer: 'hello' }], 'one that can search is not given what came from Linear');
  const older = async (tools) => JSON.parse((await ask('scout', tools, { remembered: earlier })).input.split('\n').at(-1)).remembered;
  assert.deepEqual([await older(['web_search']), await older([])], [[{ from: 'person 1', text: 'ABC-1?' }, { from: 'person 2', text: 'hi', answer: 'hello' }], earlier.map(({ private: _, ...e }) => e)], 'nor is it from what was said there lately');
  assert.deepEqual(await given([]), earlier.map(({ private: _, ...e }) => e));
  assert.equal(w.minted.length, minted);
  const none = await ask('scout', ['linear'], { grants: { mint: async () => null, revoke: async () => {}, waited: async () => 0 } });
  assert.deepEqual(has(none), ['', false, 1], 'no grant');
  assert.match(flag(none.argv, '--system-prompt'), /You have no tools and can't look anything up/);
  await assert.rejects(w.prov.guestReply(w.user, w.bot.scout, { id: '00000000-0000-4000-8000-000000000001', bot: { name: 'scout', tools: ['linear'] }, message: { from: 'p', text: 'x' }, grants: { mint: async () => { throw new Error('no'); }, revoke: w.grants.revoke, waited: async () => 0 } }));
  assert.equal(w.revoked, 3, 'also when it goes wrong');
});

test('what has to come last is after what is said about the tools, and is there without any too', async (t) => {
  const w = await setup(t);
  for (const o of [ALONE, {}]) {
    const plain = await w.run('scout', { ...o, note: true });
    assert.equal(await w.run('scout', { ...o, note: true, last: '\n\n(archie: be yourself.)' }), `${plain}\n\n(archie: be yourself.)`);
  }
  assert.ok(await w.run('scout', { ...ALONE, note: true }), 'something is said about them');
});

test('a bot with its own app in Discord is told that acting there can be turned on, only where its owner alone reads it, until it is', async (t) => {
  const w = await setup(t);
  w.tools = createConnections({ db: w.db, vault: {}, open: async () => true, apply: async () => {}, relay: { url: 'https://archie.test/relay/v1' }, everyday: offered(null, { ownApps: true }) });
  w.prov = w.make({ grants: { mint: async () => 'arg_test' } });
  const told = async (name, o) => /asked to do something in Discord itself.*the user can turn on Discord for you with \/archie tools/.test(await w.run(name, { note: true, ...o }));
  // Where others read the answer, nothing says which apps the bot has.
  const ask = async (name) => { assert.doesNotMatch(await w.run(name, { note: true }), /Discord/); return told(name, ALONE); };
  for (const o of [{ othersRead: true, logged: false }, { othersRead: true, logged: true }, { othersRead: false, logged: true }]) { // the last: a later run in a channel can read it in the log
    for (const down of [[], [{ name: 'docs', why: 'key' }]]) assert.equal(toolsNote(down, { ...o, could: ['Discord'] }), toolsNote(down, o));
  }
  assert.match(toolsNote([], { othersRead: false, logged: false, could: ['Discord'] }), /turn on Discord/);
  assert.equal(await ask('scout'), false);
  await w.db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '100', '101', 'App', 7)", [w.bot.scout, w.user]);
  assert.deepEqual([await ask('scout'), await ask('writer')], [true, false]);
  assert.equal(await told('scout', { noTools: true }), false, 'not in a run that is to have none');
  await w.tools.add(w.user, { name: 'discord', url: EVERYDAY.find((e) => e.name === 'discord').url, bot: w.bot.scout }, back);
  assert.equal(await ask('scout'), false);
});
