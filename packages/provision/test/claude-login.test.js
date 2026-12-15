// Signing a sandbox in to Claude: the terminal, the check and a user's own API key, against the fake Archil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createArchilApi, createMemoryStore, createProvisioner, DEFAULT_NETWORK, KEY_PLACEHOLDER, networkWithKey, readCheck } from '../src/index.js';
import { createFakeArchil } from '../src/fake-archil.js';

const SETTLE = { waitMs: 40, retryMs: 5, callMs: 20 };
const tick = (ms = 10) => new Promise((r) => { setTimeout(r, ms); });

async function setup({ onRun, onTerminal, claudeKey } = {}) {
  const api = createFakeArchil({ onRun, onTerminal });
  const store = createMemoryStore();
  const userId = randomUUID();
  const botId = randomUUID();
  store.addUser(userId);
  store.addBot(botId, userId);
  const { imageId } = await api.buildImage({ dockerfile: 'FROM x' });
  const prov = createProvisioner({ api, store, imageId, settle: SETTLE, claudeKey });
  await prov.provisionUser(userId);
  api.calls.length = 0;
  const { sandboxId } = await store.getUser(userId);
  return { api, store, prov, userId, botId, sandboxId, of: (m) => api.calls.filter(([x]) => x === m) };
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
  await term.write('abc');
  await term.write('\r');
  assert.deepEqual(await term.done, { exitCode: 0 });
  assert.deepEqual([typed, printed], ['abc\r', 'code? ok']);
  const [[, , argv, opts]] = w.of('openTerminal');
  assert.deepEqual([argv[0], argv[1], argv[3]], ['/opt/archie/bin/run-group', 'start', 'archie']);
  assert.deepEqual(argv.slice(4), ['env', 'HOME=/mnt/archil/home', 'DISABLE_AUTOUPDATER=1', 'TERM=xterm-256color', 'claude', 'auth', 'login', '--claudeai']);
  assert.deepEqual([opts.user, opts.cols, opts.rows, opts.timeoutSeconds], ['root', 80, 24, 660]);
  // Ended and confirmed, with the same handle, before anything else may run there.
  assert.deepEqual(w.of('run').map(([, , a]) => a), [['/opt/archie/bin/run-group', 'end', argv[2]]]);
  assert.ok(!JSON.stringify(w.api.calls).includes('abc'));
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
  assert.deepEqual(await a.done, { exitCode: null });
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
