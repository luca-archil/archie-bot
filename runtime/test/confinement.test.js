// Review 1, must-fix 1 and 4: the runtime's own I/O (prompt files, run logs) gets the same confinement
// as tool calls, and the deadline and token threshold hold during tool work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { AGENTS_MAX_BYTES, JOB_MAX, PERSONA_LIMITS, renderAgents } from '@archie/core';
import { runBot, createScriptedProvider, REPLIES } from '@archie/runtime';
import { PROMPT_FILE_BYTES } from '../src/prompt.js';
import { say, call, calls } from '../src/providers/scripted.js';
import { makeDisks } from './helpers.js';

async function withOutside() {
  const disks = await makeDisks({ agents: null });
  const outside = path.join(disks.base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.md'), 'TOP SECRET');
  await writeFile(path.join(outside, 'index.md'), '- leaked: TOP SECRET');
  return { ...disks, outside };
}

test('prompt files reached through links are not loaded, and outside data never reaches the model', async () => {
  const { botDir, userDir, outside } = await withOutside();
  await symlink(path.join(outside, 'secret.md'), path.join(botDir, 'AGENTS.md'));
  await symlink(outside, path.join(botDir, 'memory'));
  await symlink(path.join(outside, 'index.md'), path.join(userDir, 'profile', 'index.md'));
  const provider = createScriptedProvider([say('hi')]);
  const result = await runBot({ allowSharedFilesystem: true, botDir, userDir, provider, event: { kind: 'message', text: 'x' } });
  assert.equal(result.status, 'succeeded');
  const sent = JSON.stringify(provider.calls);
  assert.doesNotMatch(sent, /TOP SECRET/);
  assert.match(provider.calls[0].system, /AGENTS\.md \(your job\)">\n\(not loaded: "AGENTS\.md" is a link/);
  assert.match(provider.calls[0].system, /memory\/index\.md">\n\(not loaded: "memory" is not a folder/);
});

test('prompt files are size-capped and special files do not block', async () => {
  const { botDir } = await makeDisks({ agents: 'A'.repeat(AGENTS_MAX_BYTES * 5) });
  await mkdir(path.join(botDir, 'memory'));
  execFileSync('mkfifo', [path.join(botDir, 'memory', 'index.md')]);
  const provider = createScriptedProvider([say('hi')]);
  await runBot({ allowSharedFilesystem: true, botDir, provider, event: { kind: 'message', text: 'x' } });
  const { system } = provider.calls[0];
  assert.match(system, new RegExp(`A{${AGENTS_MAX_BYTES}}\\n\\[\\.\\.\\. cut at ${AGENTS_MAX_BYTES} bytes`));
  assert.ok(system.length < AGENTS_MAX_BYTES + PROMPT_FILE_BYTES);
  assert.match(system, /memory\/index\.md">\n\(not loaded: "index\.md" is not a regular file\)/);
});

test('the longest personality and job that can be saved are told whole, in any script', async () => {
  for (const fill of ['語', '😀', 'я\n', '語\n']) {
    const long = (n) => fill.repeat(n).slice(0, n - 2).trim() + '終';
    const agents = renderAgents({ name: 'x', displayName: '語'.repeat(PERSONA_LIMITS.displayName), personality: long(PERSONA_LIMITS.personality), greeting: '語'.repeat(PERSONA_LIMITS.greeting), job: long(JOB_MAX) });
    const { botDir } = await makeDisks({ agents });
    const provider = createScriptedProvider([say('hi')]);
    await runBot({ allowSharedFilesystem: true, botDir, provider, event: { kind: 'message', text: 'x' } });
    assert.ok(provider.calls[0].system.includes(agents.trim()), `${JSON.stringify(fill)}, ${Buffer.byteLength(agents)} bytes`);
  }
});

test('run logs cannot be redirected through a links: runs/ as a link fails the run before anything is written', async () => {
  const { botDir, outside } = await withOutside();
  await symlink(outside, path.join(botDir, 'runs'));
  await assert.rejects(
    runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([say('hi')]), event: { kind: 'message', text: 'x' }, runId: 'r1' }),
    /not a folder/,
  );
  assert.deepEqual((await readdir(outside)).sort(), ['index.md', 'secret.md']);
});

test('a log file planted as a link inside a fresh run folder is impossible: the folder must be new', async () => {
  const { botDir, outside } = await withOutside();
  await mkdir(path.join(botDir, 'runs', 'r1'), { recursive: true });
  await symlink(path.join(outside, 'secret.md'), path.join(botDir, 'runs', 'r1', 'result.json'));
  await assert.rejects(runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([say('hi')]), event: { kind: 'message', text: 'x' }, runId: 'r1' }), /EEXIST/);
  assert.equal(await readFile(path.join(outside, 'secret.md'), 'utf8'), 'TOP SECRET');
});

test('the model cannot rewrite its own or older run logs', async () => {
  const { botDir } = await makeDisks();
  await runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([say('first')]), event: { kind: 'message', text: 'x' }, runId: 'old' });
  const before = await readFile(path.join(botDir, 'runs', 'old', 'result.json'), 'utf8');
  const provider = createScriptedProvider([
    calls(
      call('write_file', { path: '/mnt/archil/bot/runs/old/result.json', content: '{}' }),
      call('write_file', { path: '/mnt/archil/bot/runs/new/transcript.jsonl', content: 'forged', mode: 'append' }),
    ),
    say('tried'),
  ]);
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: { kind: 'message', text: 'y' }, runId: 'new' });
  assert.equal(result.status, 'succeeded');
  const results = provider.calls[1].messages.at(-1).content;
  assert.ok(results.every((r) => r.isError && /written by the system only/.test(r.content)));
  assert.equal(await readFile(path.join(botDir, 'runs', 'old', 'result.json'), 'utf8'), before);
  assert.doesNotMatch(await readFile(path.join(botDir, 'runs', 'new', 'transcript.jsonl'), 'utf8'), /^forged/m);
});

test('tool calls do not start once the deadline has passed', async (t) => {
  const { botDir } = await makeDisks();
  let clock = 1_000_000;
  t.mock.method(Date, 'now', () => clock);
  const provider = createScriptedProvider([
    () => {
      clock += 60_000; // this model turn took a minute of a 30 s budget
      return calls(call('write_file', { path: '/mnt/archil/bot/late.md', content: 'x' }));
    },
  ]);
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: { kind: 'message', text: 'x' }, budget: { maxMs: 30_000 } });
  assert.deepEqual([result.status, result.reason, result.reply], ['failed', 'budget', REPLIES.budget]);
  await assert.rejects(readFile(path.join(botDir, 'late.md')), /ENOENT/);
});

test('token threshold: tools do not start after it is crossed, but a finished answer still counts', async () => {
  const { botDir } = await makeDisks();
  const heavy = (turn) => ({ ...turn, usage: { inputTokens: 900, outputTokens: 200 } });
  const toolTurn = await runBot({
    allowSharedFilesystem: true,
    botDir,
    provider: createScriptedProvider([heavy(calls(call('write_file', { path: '/mnt/archil/bot/x.md', content: 'x' })))]),
    event: { kind: 'message', text: 'x' },
    budget: { maxTokens: 1000 },
  });
  assert.deepEqual([toolTurn.reason, toolTurn.turns], ['budget', 1]);
  await assert.rejects(readFile(path.join(botDir, 'x.md')), /ENOENT/);

  const answer = await runBot({ allowSharedFilesystem: true, botDir, provider: createScriptedProvider([heavy(say('done'))]), event: { kind: 'message', text: 'x' }, budget: { maxTokens: 1000 } });
  assert.deepEqual([answer.status, answer.reply], ['succeeded', 'done']);
});
