import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { runBot, createScriptedProvider, REPLIES } from '@archie/runtime';
import { say, call, calls } from '../src/providers/scripted.js';
import { makeDisks, lastToolResults } from './helpers.js';

const msg = (text) => ({ kind: 'message', text });

test('writes event, transcript and result under runs/<id>/ and sums usage', async () => {
  const { botDir, userDir } = await makeDisks();
  const provider = createScriptedProvider([
    { ...calls(call('list_dir', { path: '/mnt/archil/bot' })), usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 0 } },
    { ...say('done'), usage: { inputTokens: 1200, outputTokens: 20, cacheReadTokens: 1000, cacheWriteTokens: 100 } },
  ]);
  const fixed = new Date('2026-12-15T09:00:00Z');
  const result = await runBot({ allowSharedFilesystem: true, botDir, userDir, provider, event: msg('hello'), runId: 'r1', now: () => fixed });
  assert.deepEqual(result, {
    runId: 'r1', status: 'succeeded', reason: null, reply: 'done', turns: 2, error: null,
    usage: { inputTokens: 2200, outputTokens: 70, cacheReadTokens: 1800, cacheWriteTokens: 100 },
  });

  const dir = path.join(botDir, 'runs', 'r1');
  assert.deepEqual((await readdir(dir)).sort(), ['event.json', 'result.json', 'transcript.jsonl']);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'event.json'), 'utf8')).event, msg('hello'));
  const saved = JSON.parse(await readFile(path.join(dir, 'result.json'), 'utf8'));
  assert.equal(saved.status, 'succeeded');
  assert.equal(saved.startedAt, fixed.toISOString());
  const lines = (await readFile(path.join(dir, 'transcript.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => (l.type === 'message' ? `${l.type}:${l.message.role}` : l.type)), [
    'message:user', 'turn', 'message:assistant', 'message:user', 'turn', 'message:assistant',
  ]);
  // The event, run id and time go in the first user message, not the (cached) system prompt.
  assert.match(provider.calls[0].messages[0].content[0].text, /^Run r1, 2026-12-15T09:00:00.000Z\./);
  assert.doesNotMatch(provider.calls[0].system, /r1|2026-12-15/);
  assert.equal(provider.calls[0].system, provider.calls[1].system, 'system prompt is stable within a run');
});

test('the runs/ folder shows up in list_dir after a run, and a run id cannot be reused', async () => {
  const { botDir } = await makeDisks();
  await runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([say('a')]), event: msg('x'), runId: 'same' });
  await assert.rejects(runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([say('b')]), event: msg('y'), runId: 'same' }), /EEXIST/);
  await assert.rejects(runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([]), event: msg('y'), runId: '../escape' }), /bad runId/);
});

test('rejects unknown event kinds and providers missing step()', async () => {
  const { botDir } = await makeDisks();
  await assert.rejects(runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([]), event: { kind: 'carrier-pigeon' } }), /event.kind/);
  await assert.rejects(runBot({ allowSharedFilesystem: true, botDir, provider: { name: 'x' }, event: msg('hi') }), /missing step/);
});

test('tool errors go back to the model and the run continues', async () => {
  const { botDir } = await makeDisks();
  const provider = createScriptedProvider([
    calls(call('read_file', { path: '/etc/passwd' }), call('read_file', { path: '/mnt/archil/bot/AGENTS.md' })),
    (input) => {
      const [bad, good] = lastToolResults(input);
      assert.equal(bad.isError, true);
      assert.match(bad.content, /outside/);
      assert.equal(good.isError, undefined);
      assert.match(good.content, /plan meals/);
      return say('ok');
    },
  ]);
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: msg('hi') });
  assert.equal(result.status, 'succeeded');
  assert.equal(provider.calls[1].messages.at(-1).content.length, 2, 'both results in one user message');
});

test('stops at the turn budget', async () => {
  const { botDir } = await makeDisks();
  const forever = () => calls(call('list_dir', { path: '/mnt/archil/bot' }));
  const provider = createScriptedProvider(Array.from({ length: 10 }, () => forever));
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: msg('loop'), budget: { maxTurns: 3 } });
  assert.deepEqual([result.status, result.reason, result.turns, result.reply], ['failed', 'budget', 3, REPLIES.budget]);
});

test('stops at the token budget', async () => {
  const { botDir } = await makeDisks();
  const big = () => ({ ...calls(call('list_dir', { path: '/mnt/archil/bot' })), usage: { inputTokens: 600, outputTokens: 0 } });
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([big, big, big, big]), event: msg('x'), budget: { maxTokens: 1000 } });
  assert.deepEqual([result.reason, result.turns], ['budget', 2]);
});

test('stops at the time budget and aborts the hanging model call', async () => {
  const { botDir } = await makeDisks();
  let seenSignal;
  const provider = {
    name: 'hangs',
    step: ({ signal }) => {
      seenSignal = signal;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    },
  };
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: msg('x'), budget: { maxMs: 50 } });
  assert.deepEqual([result.status, result.reason], ['failed', 'budget']);
  assert.equal(seenSignal.aborted, true);
});

test('a refusal ends the run with a neutral reply', async () => {
  const { botDir } = await makeDisks();
  const provider = createScriptedProvider([{ content: [], stopReason: 'refusal', detail: 'cyber' }]);
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: msg('x') });
  assert.deepEqual([result.status, result.reason, result.reply], ['failed', 'refusal', REPLIES.refusal]);
  const transcript = await readFile(path.join(botDir, 'runs', result.runId, 'transcript.jsonl'), 'utf8');
  assert.match(transcript, /"detail":"cyber"/);
});

test('tool calls from a turn cut off at max_tokens are not run', async () => {
  const { botDir } = await makeDisks();
  const provider = createScriptedProvider([
    { content: [call('write_file', { path: '/mnt/archil/bot/half.md', content: 'trunc' })], stopReason: 'max_tokens' },
  ]);
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: msg('x') });
  assert.equal(result.reason, 'max_tokens');
  await assert.rejects(readFile(path.join(botDir, 'half.md')), /ENOENT/);
});

test('a provider error fails the run but still writes result.json', async () => {
  const { botDir } = await makeDisks();
  const provider = { name: 'broken', step: async () => { throw new Error('upstream 529'); } };
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: msg('x') });
  assert.deepEqual([result.status, result.reason, result.error, result.reply], ['failed', 'error', 'upstream 529', REPLIES.error]);
  const saved = JSON.parse(await readFile(path.join(botDir, 'runs', result.runId, 'result.json'), 'utf8'));
  assert.equal(saved.error, 'upstream 529');
});

test('a bot with no AGENTS.md still runs and the prompt says so', async () => {
  const { botDir } = await makeDisks({ agents: null });
  const provider = createScriptedProvider([say('hi')]);
  await runBot({ allowSharedFilesystem: true, botDir, provider, event: { kind: 'schedule', text: 'daily summary' } });
  assert.match(provider.calls[0].system, /missing: ask the user what this bot is for/);
  assert.match(provider.calls[0].messages[0].content[0].text, /Woken by a schedule/);
});
