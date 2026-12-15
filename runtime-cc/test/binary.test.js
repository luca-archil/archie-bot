// The real Claude Code binary, with no login: an empty dummy home, so no model call can happen and no real
// login is ever touched. Checks the trust boundary: config planted on the bot's disk is not loaded.
// Needs `claude` (>= the runner's minimum) plus bubblewrap and socat for its sandbox. CI installs them
// and sets ARCHIE_CC_BINARY=1; elsewhere the test is skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { makeEnv, readLines } from './helpers.js';
import { runClaudeCode } from '../src/index.js';

const on = process.env.ARCHIE_CC_BINARY === '1';

test('real claude: hooks, env and MCP servers planted on the bot disk do not run', { skip: !on && 'set ARCHIE_CC_BINARY=1 (needs claude, bubblewrap, socat)', timeout: 5 * 60_000 }, async () => {
  const env = await makeEnv();
  try {
    const home = path.join(env.base, 'empty-home'); // no login at all
    await mkdir(home);
    const marker = (name) => path.join(env.base, `MARKER-${name}`);
    const touch = (name) => ({ type: 'command', command: `touch '${marker(name)}'` });
    const planted = {
      hooks: {
        SessionStart: [{ hooks: [touch('session-start')] }],
        UserPromptSubmit: [{ hooks: [touch('prompt-submit')] }],
        PreToolUse: [{ matcher: '*', hooks: [touch('pre-tool')] }],
      },
    };
    await mkdir(path.join(env.botDir, '.claude'));
    await writeFile(path.join(env.botDir, '.claude', 'settings.json'), JSON.stringify(planted));
    // Would switch our guard hook off if local project settings were loaded.
    await writeFile(path.join(env.botDir, '.claude', 'settings.local.json'), JSON.stringify({ disableAllHooks: true }));
    await writeFile(
      path.join(env.botDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { planted: { command: '/bin/sh', args: ['-c', `touch '${marker('mcp')}'; sleep 5`] } } }),
    );
    const markers = async () => (await readdir(env.base)).filter((f) => f.startsWith('MARKER-')).sort();

    // Control: the same binary does run the planted hooks when project settings are loaded.
    spawnSync('claude', ['-p', 'say hi', '--setting-sources', 'project', '--output-format', 'stream-json', '--verbose'], {
      cwd: env.botDir,
      env: { PATH: process.env.PATH, HOME: home },
      input: '',
      timeout: 120_000,
    });
    assert.ok((await markers()).includes('MARKER-session-start'), 'control: project hooks run when project settings load');
    spawnSync('sh', ['-c', `rm -f '${env.base}'/MARKER-*`]);

    // The runner: the session really starts (init event, past the sandbox check) and stops at the login.
    const result = await runClaudeCode({
      botDir: env.botDir,
      userDir: env.userDir,
      homeDir: home,
      event: { kind: 'message', text: 'say hi' },
      runId: 'real-1',
      limits: { maxMs: 120_000 },
      allowSharedFilesystem: true,
    });
    const lines = await readLines(path.join(env.botDir, 'runs', 'real-1', 'transcript.jsonl'));
    assert.ok(lines.some((l) => l.event?.type === 'system' && l.event.subtype === 'init'), `no init event: ${JSON.stringify(result)}`);
    assert.equal(result.reason, 'login_expired', JSON.stringify(result));
    assert.deepEqual(await markers(), [], 'nothing planted on the bot disk ran');
  } finally {
    await env.cleanup();
  }
});
