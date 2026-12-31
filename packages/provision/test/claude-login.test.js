// Signing a sandbox in to Claude: the terminal, the check and a user's own API key, against the fake Archil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ImageNotApprovedError, UnresolvedRunError, createArchilApi, createMemoryStore, createProvisioner, DEFAULT_NETWORK, IMAGES_WITHOUT_CHANNELS, IMAGES_WITHOUT_FILES, IMAGES_WITHOUT_NO_WEB, IMAGES_WITHOUT_CONTEXT, KEY_PLACEHOLDER, networkWithKey, readCheck } from '../src/index.js';
import { createFakeArchil } from '../src/fake-archil.js';

const SETTLE = { waitMs: 40, retryMs: 5, callMs: 20 };
const TYPED = 'typed-Zq7-not-hex';
const tick = (ms = 10) => new Promise((r) => { setTimeout(r, ms); });

async function setup({ onRun, onTerminal, claudeKey } = {}) {
  const api = createFakeArchil({ onRun, onTerminal });
  const store = createMemoryStore();
  const userId = randomUUID();
  const botId = randomUUID();
  store.addUser(userId);
  store.addBot(botId, userId);
  const { imageId } = await api.buildImage({ dockerfile: 'FROM x' });
  const prov = createProvisioner({ api, store, imageId, approvedImageId: imageId, settle: SETTLE, claudeKey });
  await prov.provisionUser(userId);
  api.calls.length = 0;
  const { sandboxId } = await store.getUser(userId);
  return { api, store, prov, imageId, userId, botId, sandboxId, of: (m) => api.calls.filter(([x]) => x === m) };
}

test('openLogin: runs only `claude auth login`, as the run user in its own group, and passes bytes both ways', async () => {
  let typed = '';
  const w = await setup({ onTerminal: (t) => {
    t.print('code? ');
    t.onInput((s) => { typed += s; if (s.includes('\r')) { t.print('ok'); t.exit(0); } });
  } });
  let printed = '';
  const term = await w.prov.openLogin(w.userId, { cols: 80, rows: 24, onOutput: (d) => { printed += Buffer.from(d).toString(); } });
  await term.resize({ cols: 100, rows: 30 });
  await term.write(TYPED);
  await term.write('\r');
  assert.deepEqual(await term.done, { exitCode: 0, unresolved: false });
  assert.deepEqual([typed, printed], [`${TYPED}\r`, 'code? ok']);
  const [[, , argv, opts]] = w.of('openTerminal');
  assert.deepEqual([argv[0], argv[1], argv[3]], ['/opt/archie/bin/run-group', 'start', 'archie']);
  assert.deepEqual(argv.slice(4), ['env', 'HOME=/mnt/archil/home', 'DISABLE_AUTOUPDATER=1', 'TERM=xterm-256color', 'claude', 'auth', 'login', '--claudeai']);
  assert.deepEqual([opts.user, opts.cols, opts.rows, opts.timeoutSeconds], ['root', 80, 24, 660]);
  // Ended and confirmed, with the same handle, before anything else may run there.
  assert.deepEqual(w.of('run').map(([, , a]) => a), [['/opt/archie/bin/run-group', 'end', argv[2]]]);
  assert.ok(!JSON.stringify(w.api.calls).includes(TYPED));
});

test('openLogin: no bot runs while it is open; it ends on close, on abort and at the time limit', async () => {
  const w = await setup({ onTerminal: () => {}, onRun: async ({ argv }) => (argv.includes('archie-cc-run')
    ? { stdout: `${JSON.stringify({ type: 'result', status: 'succeeded' })}\n` } : { exitCode: 0 }) });
  await w.prov.addBot(w.userId, w.botId);
  const o = { cols: 80, rows: 24, onOutput: () => {} };
  const a = await w.prov.openLogin(w.userId, o);
  let ran = false;
  const run = w.prov.runBot(w.userId, w.botId, { event: { kind: 'message' } }).then(() => { ran = true; });
  await tick();
  assert.equal(ran, false);
  a.close();
  assert.deepEqual(await a.done, { exitCode: null, unresolved: false });
  await run;

  const gone = new AbortController();
  const b = await w.prov.openLogin(w.userId, { ...o, signal: gone.signal });
  gone.abort();
  await b.done;
  await assert.rejects(w.prov.openLogin(w.userId, { ...o, signal: gone.signal }), { name: 'AbortError' });
  const c = await w.prov.openLogin(w.userId, { ...o, maxMs: 10 });
  await c.done;
  assert.equal(w.of('openTerminal').length, 3);
});

test('openLogin: if its end cannot be confirmed, the sandbox is stopped', async () => {
  const w = await setup({ onTerminal: () => {}, onRun: async () => ({ exitCode: 1 }) });
  const term = await w.prov.openLogin(w.userId, { cols: 80, rows: 24, onOutput: () => {} });
  term.close();
  await term.done;
  assert.equal((await w.api.getSandbox(w.sandboxId)).status, 'stopped');
});

test('a sign-in or check that cannot be confirmed over stays on record, and no bot runs until it is', async () => {
  let stuck = true;
  const w = await setup({ onTerminal: () => {}, onRun: async ({ argv }) => (argv[1] === 'end' ? { exitCode: stuck ? 1 : 0 }
    : { stdout: argv.includes('archie-cc-run') ? `${JSON.stringify({ type: 'result', status: 'succeeded' })}\n` : said() }) });
  await w.prov.addBot(w.userId, w.botId);
  const { stopSandbox } = w.api;
  const bots = () => w.of('run').filter(([, , a]) => a.includes('archie-cc-run')).length;
  for (const begin of [async () => { const t = await w.prov.openLogin(w.userId, { cols: 80, rows: 24, onOutput: () => {} }); t.close(); assert.deepEqual(await t.done, { exitCode: null, unresolved: true }); },
    () => assert.rejects(w.prov.checkClaude(w.userId), UnresolvedRunError)]) {
    stuck = true;
    w.api.stopSandbox = async () => { throw new Error('no answer'); };
    const n = bots();
    await begin();
    assert.equal((await w.store.listLaunches(w.userId)).length, 1);
    await assert.rejects(w.prov.runBot(w.userId, w.botId, { event: { kind: 'message' } }), UnresolvedRunError);
    await assert.rejects(w.prov.pauseUser(w.userId), UnresolvedRunError);
    assert.equal(bots(), n);
    stuck = false;
    w.api.stopSandbox = stopSandbox;
    assert.equal((await w.prov.runBot(w.userId, w.botId, { event: { kind: 'message' } })).result.status, 'succeeded');
    assert.deepEqual(await w.store.listLaunches(w.userId), []);
  }
});

test('only a sandbox made from the approved image may hold a login or key; provisionUser replaces another one', async () => {
  const w = await setup({ onRun: async ({ argv }) => (argv[1] === 'end' ? {} : { stdout: said() }) });
  await w.prov.addBot(w.userId, w.botId);
  const next = (await w.api.buildImage({ dockerfile: 'FROM y' })).imageId;
  const make = (o) => createProvisioner({ api: w.api, store: w.store, settle: SETTLE, ...o });
  const login = (p) => p.openLogin(w.userId, { cols: 80, rows: 24, onOutput: () => {} });
  w.api.calls.length = 0;
  for (const p of [make({ imageId: next, approvedImageId: next }), make({ imageId: w.imageId }), make({ imageId: w.imageId, approvedImageId: next })]) {
    await assert.rejects(login(p), ImageNotApprovedError);
    await assert.rejects(p.checkClaude(w.userId), ImageNotApprovedError);
  }
  const keyed = make({ imageId: next, approvedImageId: next, claudeKey: async () => 'k' });
  await assert.rejects(keyed.applyClaudeKey(w.userId), ImageNotApprovedError);
  await assert.rejects(make({ imageId: next, claudeKey: async () => 'k' }).provisionUser(w.userId), ImageNotApprovedError);
  assert.ok(!w.api.calls.some(([m]) => ['run', 'openTerminal', 'updateNetwork', 'stopSandbox', 'deleteSandbox'].includes(m)), 'refused before anything changed');
  await w.store.updateUser(w.userId, { sandboxImageId: null });
  await assert.rejects(login(w.prov), ImageNotApprovedError, 'not known is not approved');

  const p = make({ imageId: next, approvedImageId: next });
  const before = await w.store.getUser(w.userId);
  await p.provisionUser(w.userId);
  const after = await w.store.getUser(w.userId);
  assert.notEqual(after.sandboxId, before.sandboxId);
  assert.deepEqual([after.homeDiskId, after.profileDiskId, after.sandboxImageId], [before.homeDiskId, before.profileDiskId, next]);
  assert.equal(w.api.specOf(after.sandboxId).imageId, next);
  assert.equal(w.api.specOf(after.sandboxId).mounts.length, 3);
  assert.equal((await p.checkClaude(w.userId)).ok, true);
});

const said = (o) => `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's', ...o })}\n`;

test('checkClaude: one request with no tools or settings; what it means', async () => {
  let answer = { stdout: said() };
  const w = await setup({ onRun: async ({ argv }) => (argv[1] === 'end' ? {} : answer) });
  assert.deepEqual(await w.prov.checkClaude(w.userId), { ok: true, reason: null, detail: null });
  const argv = w.of('run')[0][2];
  assert.equal(argv[argv.indexOf('--tools') + 1], '');
  assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
  assert.ok(argv.includes('--no-session-persistence'));
  assert.ok(!argv.some((a) => a.startsWith('ANTHROPIC_API_KEY')));
  answer = { stdout: said({ is_error: true, result: 'Not logged in · Please run /login' }), exitCode: 1 };
  assert.equal((await w.prov.checkClaude(w.userId)).reason, 'not_signed_in');
});

test('readCheck: every other answer', () => {
  const of = (o, more) => readCheck({ stdout: said({ is_error: true, ...o }), exitCode: 1, ownKey: false, ...more });
  assert.deepEqual(of({ result: 'Invalid API key' }, { ownKey: true }), { ok: false, reason: 'key_rejected', detail: null });
  assert.equal(of({ result: "You've hit your weekly limit · resets 3pm" }).reason, 'usage_limit');
  // A usage limit never hides a rejection, in whichever form and order the two come.
  const limit = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } });
  const rejected = JSON.stringify({ type: 'assistant', error: 'authentication_failed', message: { content: [] } });
  const invalid = said({ is_error: true, result: 'Invalid API key' }).trim();
  const limited = said({ is_error: true, result: "You've hit your weekly limit" }).trim();
  for (const lines of [[limit, invalid], [limit, rejected], [rejected, limit], [rejected, limited]]) {
    assert.equal(readCheck({ stdout: lines.join('\n'), exitCode: 1, ownKey: true }).reason, 'key_rejected', lines.join());
    assert.equal(readCheck({ stdout: lines.join('\n'), exitCode: 1, ownKey: false }).reason, 'not_signed_in');
  }
  assert.deepEqual(of({ result: 'Your organization\u001b[31m has no access' }), { ok: false, reason: 'refused', detail: 'Your organization[31m has no access' });
  assert.equal(of({ result: 'x'.repeat(5000) }).detail.length, 300);
  assert.equal(readCheck({ stdout: 'garbage', exitCode: 1, ownKey: false }).reason, 'error');
});

test('own API key: added at egress for Anthropic only; inside there is a placeholder, and the base policy is untouched', async () => {
  let key = null;
  const w = await setup({ claudeKey: async () => key, onRun: async ({ argv }) => (argv[1] === 'end' ? {}
    : { stdout: argv.includes('archie-cc-run') ? `${JSON.stringify({ type: 'result', status: 'succeeded' })}\n` : said() }) });
  await w.prov.addBot(w.userId, w.botId);
  const policy = () => w.api.sandboxes.get(w.sandboxId).spec.network;
  const base = JSON.parse(JSON.stringify(DEFAULT_NETWORK));
  assert.deepEqual(policy(), base);

  key = 'sk-ant-api03-secret';
  await w.prov.applyClaudeKey(w.userId);
  const { allow } = policy().egress;
  assert.deepEqual(allow.filter((x) => typeof x !== 'string'), [{ target: 'api.anthropic.com', transform: { headers: { 'x-api-key': key } } }]);
  assert.deepEqual({ ...policy().egress, allow: allow.map((x) => x.target ?? x) }, base.egress, 'nothing else is different');
  await w.prov.checkClaude(w.userId);
  await w.prov.runBot(w.userId, w.botId, { event: { kind: 'message' } });
  const sent = w.of('run').map(([, , a]) => a);
  assert.ok(sent.some((a) => a.includes(`ANTHROPIC_API_KEY=${KEY_PLACEHOLDER}`)));
  const bot = sent.find((a) => a.includes('archie-cc-run'));
  assert.equal(bot[bot.indexOf('--own-api-key') + 1], KEY_PLACEHOLDER);
  assert.ok(!JSON.stringify(w.api.calls).includes(key));

  key = null;
  await w.prov.applyClaudeKey(w.userId);
  assert.deepEqual(policy(), base);
  assert.deepEqual(JSON.parse(JSON.stringify(DEFAULT_NETWORK)), base);
  assert.throws(() => networkWithKey({ egress: { default: 'deny', allow: [] } }, 'k'), /api\.anthropic\.com/);
});

test("addBot: AGENTS.md is on the new bot's disk before it is mounted", async () => {
  const w = await setup();
  const { diskId } = await w.prov.addBot(w.userId, w.botId, { agents: '# bot\n' });
  assert.equal(w.api.disks.get(diskId).files.get('AGENTS.md'), '# bot\n');
  const order = w.api.calls.map(([m]) => m);
  assert.ok(order.indexOf('putFile') < order.indexOf('startSandbox'));
  const { homeDiskId } = await w.store.getUser(w.userId);
  assert.ok(w.of('putFile').every(([, id]) => id !== homeDiskId));
});

test('adapter: terminal and network calls have the shape the SDK takes', async () => {
  const calls = [];
  const proc = { output: 'out', sendInput: async (d) => calls.push(['input', d]), resize: async (s) => calls.push(['resize', s]), wait: async () => ({ status: 'completed', exitCode: 0 }), kill: async () => {} };
  const sandbox = { run: async (...a) => { calls.push(['run', ...a]); return proc; }, updateNetwork: async (n) => calls.push(['network', n]) };
  const api = await createArchilApi({ client: { sandboxes: { get: async () => sandbox } } });
  const t = await api.openTerminal('s', ['claude', "it's"], { user: 'root', cwd: '/', cols: 80, rows: 24, timeoutSeconds: 5 });
  await t.write('x');
  await t.resize({ cols: 1, rows: 2 });
  await api.updateNetwork('s', DEFAULT_NETWORK);
  assert.deepEqual(await t.wait(), { status: 'completed', exitCode: 0 });
  assert.deepEqual(calls, [['run', "'claude' 'it'\\''s'", { user: 'root', cwd: '/', timeoutSeconds: 5, terminal: { cols: 80, rows: 24 }, collectOutput: false }],
    ['input', 'x'], ['resize', { cols: 1, rows: 2 }], ['network', DEFAULT_NETWORK]]);
});

// A claim is the caller's word that this person may still use archie. It can go at any wait, so each of these is tried with it lost
// at the first question, at the second, and so on, until the work gets through.
const gone = Object.assign(new Error('not yours any more'), { code: 'signed_out' });
const KEY = 'sk-ant-api03-tried';
const WORK = {
  provisionUser: (w, claim) => w.prov.provisionUser(w.userId, { claim }),
  openLogin: async (w, claim) => { const t = await w.prov.openLogin(w.userId, { cols: 80, rows: 24, onOutput: () => {}, claim }); t.close(); await t.done; },
  checkClaude: (w, claim) => w.prov.checkClaude(w.userId, { claim }),
  tryClaudeKey: (w, claim) => w.prov.tryClaudeKey(w.userId, KEY, async () => { w.kept += 1; return false; }, { claim }),
};
const COUNTS = { provisionUser: ['createSandbox', 'startSandbox'], openLogin: ['openTerminal'], checkClaude: ['run'], tryClaudeKey: ['run'] };
for (const [name, work] of Object.entries(WORK)) {
  test(`${name}: once the claim is lost, wherever that is, the part that counts is not sent, and the claim's own answer comes back`, async () => {
    for (let n = 1; ; n++) {
      const w = await setup({ onTerminal: () => {}, onRun: async ({ argv }) => (argv[1] === 'end' ? {} : { stdout: said() }) });
      w.kept = 0;
      // The machine is asleep for the sign-in and checks, and gone for provisionUser.
      if (name === 'provisionUser') { w.api.sandboxes.get(w.sandboxId).status = 'stopped'; } else await w.prov.pauseUser(w.userId);
      const policy = JSON.stringify(w.api.sandboxes.get(w.sandboxId).spec.network);
      w.api.calls.length = 0;
      let asked = 0;
      const claim = async () => { asked += 1; w.api.calls.push(['claim']); if (asked >= n) throw gone; };
      const counted = () => COUNTS[name].flatMap(w.of).filter(([, , a]) => a?.[1] !== 'end').length;
      let err = null;
      try { await work(w, claim); } catch (e) { err = e; }
      assert.equal(JSON.stringify(w.api.sandboxes.get(w.sandboxId).spec.network), policy, `lost at ${n}: the policy is as it was`);
      assert.deepEqual(await w.store.listLaunches(w.userId), [], `lost at ${n}`);
      if (!err) {
        assert.equal(counted(), 1);
        const { calls } = w.api;
        const first = (ops) => calls.findIndex(([op, , a]) => ops.includes(op) && a?.[1] !== 'end');
        assert.equal(calls[first(COUNTS[name]) - 1][0], 'claim', 'nothing is waited for between the last question and the part that counts');
        if (name === 'tryClaudeKey') assert.equal(calls[first(['updateNetwork']) - 1][0], 'claim', 'nor before the key goes to the machine');
        break;
      }
      assert.equal(err, gone, `lost at ${n}`);
      assert.deepEqual([counted(), w.kept], [0, 0], `lost at ${n}`);
      assert.ok(n < 30);
    }
  });
}

test('a claim lost while the lock was waited for: a sign-in, a check, a key and a machine are not begun', async () => {
  const w = await setup({ onTerminal: () => {}, onRun: async ({ argv }) => (argv[1] === 'end' ? {} : { stdout: said() }) });
  w.kept = 0;
  let on = true;
  const claim = async () => { if (!on) throw gone; };
  const first = await w.prov.openLogin(w.userId, { cols: 80, rows: 24, onOutput: () => {}, claim });
  const waiting = Object.values(WORK).map((work) => assert.rejects(work(w, claim), (e) => e === gone));
  await tick(30);
  w.api.calls.length = 0;
  on = false;
  first.close();
  await first.done;
  await Promise.all(waiting);
  assert.deepEqual(w.api.calls.filter(([op, , a]) => !['getSandbox', 'getDisk'].includes(op) && a?.[1] !== 'end'), []);
});

test('a claim lost while an earlier sign-in is being settled is said as that, not as a run that may still be going', async () => {
  let stuck = true;
  const w = await setup({ onTerminal: () => {}, onRun: async ({ argv }) => (argv[1] === 'end' ? { exitCode: stuck ? 1 : 0 } : { stdout: said() }) });
  const { stopSandbox } = w.api;
  w.api.stopSandbox = async () => { throw new Error('no answer'); };
  await assert.rejects(w.prov.checkClaude(w.userId), UnresolvedRunError);
  w.api.stopSandbox = stopSandbox;
  stuck = false;
  let asked = 0;
  await assert.rejects(w.prov.provisionUser(w.userId, { claim: async () => { asked += 1; if (asked === 2) throw gone; } }), (e) => e === gone);
  assert.equal(asked, 2);
  assert.equal((await w.store.listLaunches(w.userId)).length, 1, 'it is still on record');
  await w.prov.provisionUser(w.userId);
  assert.deepEqual(await w.store.listLaunches(w.userId), []);
});

test('only an approved image from after event.context is given it: not the two approved before, nor one that is not approved', () => {
  const make = (approvedImageId, imageId = approvedImageId) => createProvisioner({ api: {}, store: {}, imageId: imageId ?? 'i', approvedImageId }).takesContext;
  assert.equal(IMAGES_WITHOUT_CONTEXT.length, 2);
  for (const id of IMAGES_WITHOUT_CONTEXT) assert.equal(make(id), false);
  assert.equal(make(null), false);
  assert.equal(make('f'.repeat(64)), true);
});

test('only an image from after --files-dir is given files', () => {
  const takes = (approvedImageId) => createProvisioner({ api: {}, store: {}, imageId: approvedImageId ?? 'i', approvedImageId }).takesFiles;
  assert.equal(IMAGES_WITHOUT_FILES.length, 6);
  for (const id of [...IMAGES_WITHOUT_FILES, null]) assert.equal(takes(id), false);
  assert.equal(takes('f'.repeat(64)), true);
});

test('only an image from after --no-web can keep a bot from the web', () => {
  const closes = (approvedImageId) => createProvisioner({ api: {}, store: {}, imageId: approvedImageId ?? 'i', approvedImageId }).closesWeb;
  assert.equal(IMAGES_WITHOUT_NO_WEB.length, 8);
  for (const id of [...IMAGES_WITHOUT_NO_WEB, null]) assert.equal(closes(id), false);
  assert.equal(closes('f'.repeat(64)), true);
});

test('only an image from after --channel-dir is asked to close the notes in a channel', () => {
  const closes = (approvedImageId) => createProvisioner({ api: {}, store: {}, imageId: approvedImageId ?? 'i', approvedImageId }).closesNotes;
  assert.equal(IMAGES_WITHOUT_CHANNELS.length, 5);
  for (const id of [...IMAGES_WITHOUT_CHANNELS, null]) assert.equal(closes(id), false);
  assert.equal(closes('f'.repeat(64)), true);
});
