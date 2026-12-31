// A bot's outside tools: its own folder is open and named in the prompt, every other bot's is closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { makeEnv, runFixture } from './helpers.js';

test("a bot is told of its own tools, can read them, and not another bot's", async () => {
  const env = await makeEnv();
  try {
    const [mine, theirs] = ['bot-1', 'bot-2'].map((b) => path.join(env.base, 'mcp', b));
    for (const d of [mine, theirs]) { await mkdir(path.join(d, 'notes'), { recursive: true }); await writeFile(path.join(d, 'notes', 'status'), 'ok'); }
    const { result, fake } = await runFixture(env, 'success', { toolsDir: mine, toolsDown: ['linear'] });
    assert.equal(result.status, 'succeeded');
    const { argv: list } = await fake.args();
    const settings = JSON.parse(list[list.indexOf('--settings') + 1]);
    const [dir, all] = [await realpath(mine), await realpath(path.dirname(mine))];
    assert.ok(settings.sandbox.filesystem.denyRead.includes(all));
    assert.ok(settings.sandbox.filesystem.allowRead.includes(dir));
    const prompt = list[list.indexOf('--append-system-prompt') + 1];
    assert.ok(prompt.includes(`folders in ${dir}`));
    assert.match(prompt, /Not working now: linear\..*\/archie connect/);
    // The guard as this run was given it.
    const refused = (f, given = settings) => {
      const { command } = given.hooks.PreToolUse[0].hooks[0];
      const r = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: f }, cwd: env.botDir }) });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.includes('"deny"');
    };
    assert.deepEqual([mine, theirs].map((d) => refused(path.join(d, 'notes', 'status'))), [false, true]);
    // Without any, all of them are closed: the first one, of another bot, can be mounted while this one runs.
    const without = await (await runFixture(env, 'success', {})).fake.args();
    assert.ok(!JSON.stringify(without).includes('outside tools'));
    const bare = JSON.parse(without.argv[without.argv.indexOf('--settings') + 1]);
    assert.ok(bare.sandbox.filesystem.denyRead.includes('/mcp'));
    assert.ok(refused('/mcp/bot-2/notes/status', bare));
  } finally { await env.cleanup(); }
});

test('a bot kept from the web has no web tools and is told why; any other has what it had', async () => {
  const env = await makeEnv();
  try {
    const given = async (o) => {
      const { argv } = await (await runFixture(env, 'success', o)).fake.args();
      return { prompt: argv[argv.indexOf('--append-system-prompt') + 1], ...JSON.parse(argv[argv.indexOf('--settings') + 1]).permissions };
    };
    const off = await given({ noWeb: true });
    assert.ok(!off.allow.some((rule) => rule.startsWith('Web')) && off.allow.includes('Read') && off.allow.includes('Bash'));
    assert.deepEqual(off.deny.filter((rule) => rule.startsWith('Web')), ['WebSearch', 'WebFetch']);
    assert.match(off.prompt, /You can’t search the web: the user turned that off for you\. Tools you were given still work/);
    const on = await given({});
    assert.ok(on.allow.includes('WebSearch') && !on.deny.some((rule) => rule.startsWith('Web')));
    assert.ok(!on.prompt.includes('search the web'));
  } finally { await env.cleanup(); }
});

test('when tools ask first, the bot is told so and its commands may wait for the answer', async () => {
  const env = await makeEnv();
  try {
    const mine = path.join(env.base, 'mcp', 'bot-1');
    await mkdir(mine, { recursive: true });
    const given = async (o) => {
      const { argv, env: vars } = await (await runFixture(env, 'success', { toolsDir: mine, toolsDown: ['notes'], ...o })).fake.args();
      return { prompt: argv[argv.indexOf('--append-system-prompt') + 1], wait: [vars?.BASH_DEFAULT_TIMEOUT_MS, vars?.BASH_MAX_TIMEOUT_MS] };
    };
    const asks = await given({ toolsAsk: true });
    assert.match(asks.prompt, /waits up to 10 minutes/);
    assert.match(asks.prompt, /nothing was sent: don't try that call again/);
    assert.match(asks.prompt, /Not working now: notes\..*approvals yet/);
    assert.deepEqual(asks.wait, ['720000', '720000'], 'longer than the card waits (10 minutes) and than mcpfs does (11)');
    const not = await given({});
    assert.ok(!/waits up to/.test(not.prompt));
    assert.deepEqual(not.wait, [undefined, undefined]);
  } finally { await env.cleanup(); }
});
