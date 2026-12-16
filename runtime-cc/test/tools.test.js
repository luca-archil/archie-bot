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
    const { command } = settings.hooks.PreToolUse[0].hooks[0];
    const refused = (f) => {
      const r = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: f }, cwd: env.botDir }) });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.includes('"deny"');
    };
    assert.deepEqual([mine, theirs].map((d) => refused(path.join(d, 'notes', 'status'))), [false, true]);
    const without = await runFixture(env, 'success', {});
    assert.ok(!JSON.stringify(await without.fake.args()).includes('outside tools'));
  } finally { await env.cleanup(); }
});
