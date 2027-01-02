// One test per outcome, with a fake `claude` replaying stream-json fixtures (test/fixtures/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir, writeFile } from 'node:fs/promises';
import { STEPS } from '@archie/core';
import { stepOf } from '../src/stream.js';
import { makeEnv, fakeClaude, keptSession, runFixture, readJson, readLines } from './helpers.js';
import { classify, createStreamState, REPLIES, runClaudeCode, runProcess, PROC_LIMITS } from '../src/index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function withEnv(fn) {
  const env = await makeEnv();
  try {
    await fn(env);
  } finally {
    await env.cleanup();
  }
}

test('success: the reply, text chunks, usage and the run logs', () =>
  withEnv(async (env) => {
    const { result, texts } = await runFixture(env, 'success', { runId: 'r-ok' });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.reason, null);
    assert.equal(result.reply, 'Morning! Nothing on your calendar until 11.');
    assert.deepEqual(texts, ['Morning! Nothing on your calendar until 11.']);
    assert.equal(result.turns, 1);
    assert.deepEqual(result.usage, { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 9000, cacheCreationTokens: 300, costUsd: 0.0123 });
    assert.match(result.sessionId, UUID);
    assert.equal(result.loginWarning, null);

    const dir = path.join(env.botDir, 'runs', 'r-ok');
    assert.deepEqual((await readdir(dir)).sort(), ['event.json', 'result.json', 'settings.json', 'transcript.jsonl']);
    const ev = await readJson(path.join(dir, 'event.json'));
    assert.deepEqual(ev.event, { kind: 'message', text: 'hi' });
    assert.equal(ev.runner, 'claude-code');
    assert.equal(ev.resumed, false);
    const saved = await readJson(path.join(dir, 'result.json'));
    assert.equal(saved.status, 'succeeded');
    assert.equal(saved.reply, result.reply);
    const lines = await readLines(path.join(dir, 'transcript.jsonl'));
    assert.deepEqual(lines.map((l) => l.event.type), ['system', 'assistant', 'result']);
  }));

test('a new thread gets --session-id with a fresh UUID; a follow-up in the thread gets --resume', () =>
  withEnv(async (env) => {
    const first = await runFixture(env, 'success', { runId: 'r1' });
    const a1 = (await first.fake.args()).argv;
    assert.equal(a1[a1.indexOf('--session-id') + 1], first.result.sessionId);
    assert.ok(!a1.includes('--resume'));

    await keptSession(env, first.result.sessionId);
    const second = await runFixture(env, 'success', { runId: 'r2', resumeSessionId: first.result.sessionId });
    const a2 = (await second.fake.args()).argv;
    assert.equal(a2[a2.indexOf('--resume') + 1], first.result.sessionId);
    assert.ok(!a2.includes('--session-id'));
    assert.equal(second.result.sessionId, first.result.sessionId);
    assert.equal((await readJson(path.join(env.botDir, 'runs', 'r2', 'event.json'))).resumed, true);

    await assert.rejects(runFixture(env, 'success', { resumeSessionId: '--dangerously-skip-permissions' }), /session UUID/);
  }));

test('a chat that goes on has its job and notes as they are now, and is summed up early', () =>
  withEnv(async (env) => {
    const id = '22222222-2222-4222-8222-222222222222';
    await keptSession(env, id);
    for (const resumeSessionId of [null, id]) {
      const { argv, env: given } = await (await runFixture(env, 'success', { resumeSessionId })).fake.args();
      assert.equal(argv[argv.indexOf('--system-prompt-snapshot') + 1], 'off');
      assert.equal(given.CLAUDE_CODE_AUTO_COMPACT_WINDOW, resumeSessionId ? '100000' : undefined);
      assert.ok(!argv.includes('--fork-session'));
    }
  }));

test('a session can go on as a copy, which never passes for the session itself', () =>
  withEnv(async (env) => {
    const id = '33333333-3333-4333-8333-333333333333';
    await keptSession(env, id);
    const copy = await runFixture(env, 'success', { resumeSessionId: id, fork: true });
    const { argv } = await copy.fake.args();
    assert.deepEqual(argv.slice(argv.indexOf('--resume'), argv.indexOf('--resume') + 3), ['--resume', id, '--fork-session']);
    assert.deepEqual([copy.result.canFork, copy.result.sessionGone], [true, false]);
    // It ended before Claude Code said any (binary.test.js: the one it says is a new one).
    const silent = await runClaudeCode({ botDir: env.botDir, homeDir: env.homeDir, event: { kind: 'message', text: 'hi' }, resumeSessionId: id, fork: true, claudeBin: '/bin/false', allowSharedFilesystem: true });
    assert.deepEqual([silent.status, silent.sessionId], ['failed', null]);
  }));

test('with a session that is gone nothing is started, and it says so: what was said in it was left out of the message', () =>
  withEnv(async (env) => {
    const id = '33333333-3333-4333-8333-333333333333';
    for (const fork of [false, true]) {
      const { result, fake } = await runFixture(env, 'success', { resumeSessionId: id, fork });
      assert.deepEqual([result.status, result.reason, result.sessionGone, result.reply], ['failed', 'error', true, REPLIES.error]);
      await assert.rejects(fake.args(), { code: 'ENOENT' });
    }
  }));

test('max turns: --max-turns is passed and error_max_turns maps to max_turns', () =>
  withEnv(async (env) => {
    const { result, fake } = await runFixture(env, 'max-turns', { limits: { maxTurns: 2 } });
    const { argv } = await fake.args();
    assert.equal(argv[argv.indexOf('--max-turns') + 1], '2');
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'max_turns');
    assert.equal(result.reply, REPLIES.max_turns);
    assert.equal(result.turns, 2);
  }));

test('timeout: the process group is killed at the limit', () =>
  withEnv(async (env) => {
    const started = Date.now();
    const { result, texts } = await runFixture(env, 'timeout', { runId: 'r-slow', limits: { maxMs: 700 } });
    assert.ok(Date.now() - started < 10_000, 'killed well before the fixture would finish');
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'timeout');
    assert.equal(result.reply, REPLIES.timeout);
    assert.deepEqual(texts, ['Working on it...']);
    assert.equal((await readJson(path.join(env.botDir, 'runs', 'r-slow', 'result.json'))).reason, 'timeout');
  }));

test('usage limit: limitHit with the reset time, and the user is told when it resets', () =>
  withEnv(async (env) => {
    const { result } = await runFixture(env, 'usage-limit');
    assert.equal(result.reason, 'usage_limit');
    assert.deepEqual(result.limitHit, { kind: 'session', resetsAt: null, resetText: '3pm (UTC)' });
    assert.equal(result.reply, `${REPLIES.usage_limit} It resets 3pm (UTC).`);
    assert.equal(result.loginExpired, false);
  }));

test('login expiring: the run succeeds and returns loginWarning', () =>
  withEnv(async (env) => {
    const { result } = await runFixture(env, 'login-expiring');
    assert.equal(result.status, 'succeeded');
    assert.equal(result.reply, 'Done: the report is in workspace/report.md.');
    assert.deepEqual(result.loginWarning, { expiresIn: '3 days' });
    assert.equal(result.loginExpired, false);
  }));

test('login expired: loginExpired, and the user is asked to sign in again', () =>
  withEnv(async (env) => {
    const { result } = await runFixture(env, 'login-expired');
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'login_expired');
    assert.equal(result.loginExpired, true);
    assert.equal(result.reply, REPLIES.login_expired);
  }));

test('other errors: error_during_execution, a crash with no result, and a missing claude binary', () =>
  withEnv(async (env) => {
    const during = (await runFixture(env, 'error')).result;
    assert.equal(during.reason, 'error');
    assert.equal(during.error, 'Claude Code ended the run with error_during_execution (is_error)');
    assert.equal(during.reply, REPLIES.error);

    const crash = (await runFixture(env, 'crash', { runId: 'r-crash' })).result;
    assert.equal(crash.reason, 'error');
    assert.equal(crash.error, 'claude exited with code 1 and no result');
    // stderr is never logged.
    const saved = await readJson(path.join(env.botDir, 'runs', 'r-crash', 'result.json'));
    assert.ok(!JSON.stringify(saved).includes('something broke'));

    const missing = (await runFixture(env, 'success', { claudeBin: path.join(env.base, 'no-such-claude') })).result;
    assert.equal(missing.status, 'failed');
    assert.equal(missing.error, 'claude not found or its version is unreadable');
  }));

test('a cold start that fails `claude --version` once or twice is tried again, and a program that keeps failing is refused', () =>
  withEnv(async (env) => {
    const cold = await fakeClaude(env, 'success');
    await writeFile(`${cold.argsFile}.vfail`, '2');
    const ok = (await runFixture(env, 'success', { claudeBin: cold.bin, versionRetryMs: 1 })).result;
    assert.equal(ok.status, 'succeeded');
    assert.ok((await readLines(path.join(env.botDir, 'runs', ok.runId, 'transcript.jsonl'))).some((l) => l.claudeVersionTries === 3), 'the number of tries is on record');
    const broken = await fakeClaude(env, 'success');
    await writeFile(`${broken.argsFile}.vfail`, '9');
    const bad = (await runFixture(env, 'success', { claudeBin: broken.bin, versionRetryMs: 1 })).result;
    assert.equal(bad.error, 'claude not found or its version is unreadable');
  }));

test('classify: epoch reset times, other limit wordings, and a login warning is not a failed login', () => {
  const state = (result) => Object.assign(createStreamState(), { result });
  const proc = (o = {}) => ({ exitCode: 1, signal: null, timedOut: false, overflow: null, stderr: '', ...o });

  const epoch = classify(state({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1765900800' }), proc());
  assert.equal(epoch.reason, 'usage_limit');
  assert.equal(epoch.limitHit.resetsAt, '2025-12-16T16:00:00.000Z');

  const weekly = classify(state({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your weekly limit · resets Mon 9am" }), proc());
  assert.deepEqual(weekly.limitHit, { kind: 'weekly', resetsAt: null, resetText: 'Mon 9am' });

  const other = classify(
    state({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] }),
    proc({ stderr: 'Your login expires in 2 days · run /login to renew\n' }),
  );
  assert.equal(other.reason, 'error');
  assert.equal(other.loginExpired, false);
  assert.deepEqual(other.loginWarning, { expiresIn: '2 days' });

  // Model text never decides the outcome: a successful reply that talks about limits is a success.
  const talk = classify(state({ type: 'result', subtype: 'success', is_error: false, result: "You've hit your session limit, said nobody." }), proc({ exitCode: 0 }));
  assert.equal(talk.status, 'succeeded');

  assert.equal(classify(state(null), proc({ overflow: 'output too large' })).error, 'killed: output too large');
});

test('usage limit from a structured rate_limit_event: rejected quota + a generic failure gives limitHit with the reset', () =>
  withEnv(async (env) => {
    const { result } = await runFixture(env, 'quota-rejected');
    assert.equal(result.reason, 'usage_limit');
    assert.deepEqual(result.limitHit, { kind: 'five_hour', resetsAt: '2025-12-16T16:00:00.000Z', resetText: null });
    assert.equal(result.reply, `${REPLIES.usage_limit} It resets at 16:00 UTC.`);
  }));

test('a quota warning in a run that finishes is still a success; a 429 throttle is not a quota', () =>
  withEnv(async (env) => {
    const ok = (await runFixture(env, 'quota-recovered')).result;
    assert.equal(ok.status, 'succeeded');
    assert.equal(ok.limitHit, null);

    const throttled = (await runFixture(env, 'throttled')).result;
    assert.equal(throttled.reason, 'throttled');
    assert.equal(throttled.limitHit, null);
    assert.equal(throttled.reply, REPLIES.throttled);
  }));

test('model text about renewing a login sets no loginWarning', () =>
  withEnv(async (env) => {
    const { result } = await runFixture(env, 'model-says-login');
    assert.equal(result.status, 'succeeded');
    assert.equal(result.loginWarning, null);
    assert.equal(result.loginExpired, false);
  }));

test('not logged in, as the real claude 2.1.346 reports it: login_expired', () =>
  withEnv(async (env) => {
    const { result } = await runFixture(env, 'not-logged-in');
    assert.equal(result.reason, 'login_expired');
    assert.equal(result.loginExpired, true);
  }));

test('sandbox unavailable (no bubblewrap/socat), as the real claude 2.1.346 reports it: its own reason', () =>
  withEnv(async (env) => {
    const { result } = await runFixture(env, 'sandbox-unavailable');
    assert.equal(result.reason, 'sandbox_unavailable');
    assert.equal(result.reply, REPLIES.sandbox_unavailable);
    assert.equal(result.error, 'Claude Code sandbox unavailable (needs bubblewrap and socat)');
  }));

test('reset times are rebuilt from parsed parts or validated epochs; other diagnostic text never reaches the reply', () => {
  const state = (o) => Object.assign(createStreamState(), o);
  const proc = (o = {}) => ({ exitCode: 1, signal: null, timedOut: false, overflow: null, stderr: '', ...o });
  const res = (text) => ({ type: 'result', subtype: 'success', is_error: true, result: text });

  const tz = classify(state({ result: res("You've hit your weekly limit · resets Mon 9:30am (Europe/Rome)") }), proc());
  assert.equal(tz.limitHit.resetText, 'Mon 9:30am (Europe/Rome)');
  const utc = classify(state({ result: res("You've hit your weekly limit · resets 3pm (utc)") }), proc());
  assert.equal(utc.limitHit.resetText, '3pm (UTC)');

  // A marker in the time-zone position: the time is kept, the zone dropped, from stderr and from result errors.
  for (const zoneMarker of ['DummyMarker', 'Dummy/Marker']) {
    const said = `You've hit your session limit · resets 3pm (${zoneMarker})`;
    for (const c of [
      classify(state({ result: res('x') }), proc({ stderr: said })),
      classify(state({ result: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [said] } }), proc()),
      classify(state({ result: res(said) }), proc()),
    ]) {
      assert.equal(c.reason, 'usage_limit');
      assert.equal(c.limitHit.resetText, '3pm');
      assert.ok(!JSON.stringify(c).includes('Dummy'), JSON.stringify(c));
    }
  }

  const marker = "You've hit your session limit · Resets at DUMMY RESET MARKER.";
  for (const c of [
    classify(state({ result: res('x') }), proc({ stderr: marker })),
    classify(state({ result: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [marker] } }), proc()),
  ]) {
    assert.equal(c.reason, 'usage_limit');
    assert.equal(c.limitHit.resetText, null);
    assert.equal(c.reply, REPLIES.usage_limit);
    assert.ok(!JSON.stringify(c).includes('DUMMY'));
  }

  // A rejected quota with an out-of-range reset is still a usage limit, with no reset time.
  for (const resetsAt of [1e20, -5, 12.5, 'soon']) {
    const s = createStreamState();
    s.push(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } }));
    const c = classify(s, proc());
    assert.equal(c.reason, 'usage_limit');
    assert.equal(c.limitHit.resetsAt, null);
  }
});

test('the per-line output cap holds when a too-long line arrives whole in one chunk', async () => {
  const lines = [];
  const out = await runProcess({
    bin: process.execPath,
    args: ['-e', `process.stdout.write('x'.repeat(${PROC_LIMITS.lineBytes + 10}) + '\\n')`],
    cwd: '/',
    env: {},
    timeoutMs: 30_000,
    onLine: (l) => lines.push(l.length),
  });
  assert.equal(out.overflow, 'output line too large');
  assert.deepEqual(lines, []);
});

test('a mention\'s earlier messages go in the prompt before the user\'s, and not in the run\'s logs', () =>
  withEnv(async (env) => {
    const context = 'Earlier messages in this Slack channel, oldest first. Background only.\n<<<\n[<@U8>] the plan is X\n>>>';
    const { result, fake } = await runFixture(env, 'success', { runId: 'r-ctx', event: { kind: 'message', text: 'thoughts?', context } });
    assert.equal(result.status, 'succeeded');
    const prompt = (await fake.args()).argv.find((a) => a.startsWith('archie-bot run '));
    assert.ok(prompt.endsWith(`${context}\nThe user wrote:\nthoughts?`), prompt);
    const dir = path.join(env.botDir, 'runs', 'r-ctx');
    assert.deepEqual((await readJson(path.join(dir, 'event.json'))).event, { kind: 'message', text: 'thoughts?' });
    for (const name of await readdir(dir)) {
      const { readFile } = await import('node:fs/promises');
      assert.ok(!(await readFile(path.join(dir, name), 'utf8')).includes('the plan is X'), name);
    }
  }));

test('a step is one of a few words, made from which tool it is and never from what it is given', () => {
  const use = (name, input = {}) => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'SECRET' }, { type: 'tool_use', id: 't', name, input }] } });
  const at = (name, command) => stepOf(use(name, { command }), '/tools/b1');
  assert.deepEqual(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'WebSearch', 'WebFetch'].map((n) => at(n)), ['reads', 'reads', 'reads', 'writes', 'writes', 'web', 'web']);
  assert.deepEqual([at('Bash', 'date'), at('Bash', '/tools/b1/linear/tools/get --id 1'), stepOf(use('Bash', { command: 'null' }))], ['command', 'tool', 'command']);
  for (const name of ['SECRET', 'constructor', undefined]) assert.equal(at(name), null);
  for (const ev of [null, {}, { type: 'user', message: use('Read').message }, { type: 'assistant', message: { content: 'x' } }, { type: 'assistant', message: { content: [null] } }]) assert.equal(stepOf(ev), null);
  for (const name of ['Read', 'Edit', 'WebSearch', 'Bash']) assert.ok(STEPS.includes(at(name)));
  assert.ok(STEPS.includes('tool'));
});

test('a run says its steps as it goes', async () => {
  const env = await makeEnv();
  try {
    const steps = [];
    await runFixture(env, 'sensitive', { onStep: (s) => steps.push(s) });
    assert.deepEqual(steps, ['reads']);
  } finally { await env.cleanup(); }
});
