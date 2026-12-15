// The user's Claude login (~/.claude/.credentials.json) stays out of reach of the bot and of the runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { readFile, rm, symlink, readdir, mkdir, writeFile } from 'node:fs/promises';
import { makeEnv, runFixture, filesContaining, readLines, FAKE_TOKEN } from './helpers.js';
import { buildSettings, guardDecision, HOOK_PATH, DEFAULT_ALLOW } from '../src/index.js';

const OUTCOMES = ['sensitive', 'quota-rejected', 'throttled', 'sibling', 'in-scope-read', 'success', 'max-turns', 'usage-limit', 'login-expiring', 'login-expired', 'error', 'crash', 'credentials', 'memory-1', 'memory-2'];

async function withEnv(fn) {
  const env = await makeEnv();
  try {
    await fn(env);
  } finally {
    await env.cleanup();
  }
}

test('(c) Read, Bash, Grep, Glob and a planted link on ~/.claude/.credentials.json are all denied inside a run', () =>
  withEnv(async (env) => {
    // A link on the bot's disk that points at the login file.
    await symlink(path.join(env.homeDir, '.claude', '.credentials.json'), path.join(env.botDir, 'workspace', 'login-link'));
    const { result, texts } = await runFixture(env, 'credentials', { runId: 'r-cred' });
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(result.permissionDenials.map((d) => d.tool), ['Read', 'Bash', 'Grep', 'Glob', 'Read']);

    const lines = await readLines(path.join(env.botDir, 'runs', 'r-cred', 'transcript.jsonl'));
    const toolResults = lines.flatMap((l) => (l.event?.type === 'user' ? l.event.content : []));
    assert.equal(toolResults.length, 5);
    for (const r of toolResults) {
      assert.equal(r.is_error, true);
      assert.equal(r.content, undefined, 'tool results are logged by size only');
    }
    // The fake claude really performs any call the hook lets through, so the token would be here if one got out.
    assert.deepEqual(await filesContaining(env.botDir, FAKE_TOKEN), []);
    assert.ok(!JSON.stringify({ result, texts }).includes(FAKE_TOKEN));
  }));

test('(d) after every outcome, the fake token is nowhere in the run logs, results or streamed text', () =>
  withEnv(async (env) => {
    const seen = [];
    for (const fixture of OUTCOMES) {
      const { result, texts } = await runFixture(env, fixture, { runId: `r-${fixture}` });
      seen.push(JSON.stringify({ result, texts }));
    }
    const timeout = await runFixture(env, 'timeout', { runId: 'r-timeout', limits: { maxMs: 500 } });
    seen.push(JSON.stringify(timeout));
    assert.equal((await readdir(path.join(env.botDir, 'runs'))).length, OUTCOMES.length + 1);
    assert.deepEqual(await filesContaining(env.botDir, FAKE_TOKEN), []);
    assert.deepEqual(await filesContaining(env.userDir, FAKE_TOKEN), []);
    for (const s of seen) assert.ok(!s.includes(FAKE_TOKEN));
  }));

test('(d) the runner never opens the login file: a run completes with it replaced by a FIFO', { timeout: 30_000 }, () =>
  withEnv(async (env) => {
    // Opening a FIFO for reading blocks until someone writes, so any read of it would hang the run.
    const login = path.join(env.homeDir, '.claude', '.credentials.json');
    await rm(login);
    execFileSync('mkfifo', [login]);
    const { result } = await runFixture(env, 'success', { limits: { maxMs: 20_000 } });
    assert.equal(result.status, 'succeeded');
  }));

test('(d) the runner source never reads anything under ~/.claude itself', async () => {
  // Static check backing the two tests above: the only mentions of .claude in src/ are rule text, the
  // guard hook's protected paths and the bot's own <bot>/.claude/settings.json.
  const src = path.join(import.meta.dirname, '..', 'src');
  for (const f of await readdir(src)) {
    const text = await readFile(path.join(src, f), 'utf8');
    for (const line of text.split('\n')) {
      if (!/\.claude(?!\w)/.test(line) || /^\s*(\/\/|\*)/.test(line)) continue;
      assert.match(line, /deny|denyRead|fileRules|'\.claude'|\.claude\.json'|BOT_ROOT\}\/\.claude\/settings\.json|\.\/\.claude|~\/\.claude|Bash\(|BASH_RE|credentials\.json'|holds the Claude login|never read/, `${f}: ${line.trim()}`);
    }
  }
});

test('claude gets HOME = the home disk, the guard hook and deny rules, and none of the worker environment', () =>
  withEnv(async (env) => {
    process.env.ARCHIE_TEST_WORKER_SECRET = 'worker-only';
    try {
      const { fake } = await runFixture(env, 'success');
      const { argv, env: childEnv, cwd } = await fake.args();
      assert.equal(childEnv.HOME, env.homeDir);
      assert.equal(childEnv.ARCHIE_TEST_WORKER_SECRET, undefined);
      assert.equal(childEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
      assert.equal(childEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
      assert.ok(!('ANTHROPIC_API_KEY' in childEnv));
      assert.equal(cwd, env.botDir);
      const flag = (name) => argv[argv.indexOf(name) + 1];
      assert.equal(flag('--permission-mode'), 'dontAsk');
      assert.equal(flag('--setting-sources'), '', 'no user, project or local settings');
      assert.equal(flag('--output-format'), 'stream-json');
      for (const f of ['--strict-mcp-config', '--verbose', '--disable-slash-commands']) assert.ok(argv.includes(f), f);
      assert.equal(flag('--add-dir'), env.userDir, 'the profile is a working directory for native reads');
      assert.match(flag('-p'), /^archie-bot run /);

      const settings = JSON.parse(flag('--settings'));
      const runId = (await readdir(path.join(env.botDir, 'runs')))[0];
      assert.deepEqual(settings, JSON.parse(await readFile(path.join(env.botDir, 'runs', runId, 'settings.json'), 'utf8')));
      await assert.rejects(readdir(path.join(env.botDir, '.claude')), { code: 'ENOENT' }, 'nothing is written for Claude Code to load from the bot disk');
      assert.equal(settings.autoMemoryEnabled, false);
      assert.equal(settings.permissions.defaultMode, 'dontAsk');
      for (const rule of ['Read(~/.claude/**)', `Read(/${env.homeDir}/.claude/**)`, 'Edit(~/.claude/**)', 'Read(~/.claude.json)', 'Edit(./runs/**)', 'Edit(./.claude/**)', `Edit(/${env.userDir}/**)`]) {
        assert.ok(settings.permissions.deny.includes(rule), rule);
      }
      assert.ok(!JSON.stringify(settings.permissions).includes('Write('), 'Write(path) rules are not matched by Claude Code; Edit covers writes');
      assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
      assert.deepEqual(settings.sandbox.filesystem.allowRead, [env.botDir, env.userDir]);
      assert.ok(settings.sandbox.filesystem.denyRead.includes(env.base), 'the folder holding the bot disks');
      assert.ok(settings.sandbox.filesystem.denyWrite.includes(env.userDir));
      assert.equal(settings.sandbox.filesystem.disabled, false);
      assert.deepEqual(settings.sandbox.excludedCommands, []);
      assert.deepEqual(settings.permissions.allow, [...DEFAULT_ALLOW]);
      assert.ok(settings.sandbox.enabled && settings.sandbox.failIfUnavailable && !settings.sandbox.allowUnsandboxedCommands);
      assert.ok(settings.sandbox.filesystem.denyRead.includes(path.join(env.homeDir, '.claude')));
      assert.deepEqual(settings.sandbox.credentials.files, [{ path: path.join(env.homeDir, '.claude', '.credentials.json'), mode: 'deny' }]);
      const hook = settings.hooks.PreToolUse[0];
      assert.equal(hook.matcher, '*');
      assert.equal(hook.hooks[0].onFailure, 'block');
      const cmd = hook.hooks[0].command;
      assert.ok(cmd.includes(HOOK_PATH) && cmd.includes(`'--home' '${env.homeDir}'`) && cmd.includes(`'--fence' '${env.base}'`), cmd);
      assert.ok(cmd.includes(`'--allow' '${env.botDir}'`) && cmd.includes(`'--allow' '${env.userDir}'`), cmd);

      // The appended prompt carries AGENTS.md, the memory index placeholder and the profile.
      const prompt = flag('--append-system-prompt');
      assert.match(prompt, /You help the user plan their day/);
      assert.match(prompt, /nothing remembered yet/);
      assert.match(prompt, /- name: Sam/);
    } finally {
      delete process.env.ARCHIE_TEST_WORKER_SECRET;
    }
  }));

test("the bot disk's own .claude/ is never written or loaded: a planted link there is left alone", () =>
  withEnv(async (env) => {
    await symlink(path.join(env.homeDir, '.claude'), path.join(env.botDir, '.claude'));
    const { result, fake } = await runFixture(env, 'success', { runId: 'r-link' });
    assert.equal(result.status, 'succeeded');
    assert.equal((await fake.args()).argv.includes('project'), false);
    assert.deepEqual((await readdir(path.join(env.homeDir, '.claude'))).sort(), ['.credentials.json']);
  }));

test('a guard hook that cannot start blocks tool calls (onFailure: block), even on an in-scope file', () =>
  withEnv(async (env) => {
    await writeFile(path.join(env.botDir, 'workspace', 'notes.txt'), 'harmless\n');
    const ok = (await runFixture(env, 'in-scope-read')).result;
    assert.deepEqual(ok.permissionDenials, []);
    const broken = (await runFixture(env, 'in-scope-read', { guardHook: path.join(env.base, 'missing-hook.js') })).result;
    assert.deepEqual(broken.permissionDenials.map((d) => d.tool), ['Read']);
  }));

test("other bots' disks are fenced off for file tools; the profile stays readable", () =>
  withEnv(async (env) => {
    await mkdir(path.join(env.base, 'other-bot', 'memory'), { recursive: true });
    await writeFile(path.join(env.base, 'other-bot', 'memory', 'index.md'), 'OTHER-BOT-SECRET\n');
    const { result, texts } = await runFixture(env, 'sibling', { runId: 'r-sib' });
    assert.deepEqual(result.permissionDenials.map((d) => d.tool), ['Read', 'Grep']);
    const lines = await readLines(path.join(env.botDir, 'runs', 'r-sib', 'transcript.jsonl'));
    const results = lines.flatMap((l) => (l.event?.type === 'user' ? l.event.content : []));
    assert.deepEqual(results.map((r) => r.is_error), [true, true, false]);
    assert.deepEqual(await filesContaining(env.botDir, 'OTHER-BOT-SECRET'), []);
    assert.ok(!JSON.stringify({ result, texts }).includes('OTHER-BOT-SECRET'));
  }));

test('claude older than the minimum version is refused before the run', () =>
  withEnv(async (env) => {
    const { result } = await runFixture(env, 'old-version');
    assert.equal(result.status, 'failed');
    assert.equal(result.error, 'claude 2.1.200 is older than 2.1.341');
  }));

test('the home disk must be separate from the bot and profile disks', () =>
  withEnv(async (env) => {
    await mkdir(path.join(env.botDir, 'home'));
    await assert.rejects(runFixture(env, 'success', { homeDir: path.join(env.botDir, 'home') }), /separate/);
    await assert.rejects(runFixture(env, 'success', { homeDir: env.base }), /separate/);
  }));

test('guard hook script: denies with a PreToolUse decision, allows by staying silent, fails closed', () => {
  const run = (input, args = ['--home', '/h']) => spawnSync(process.execPath, [HOOK_PATH, ...args], { input, encoding: 'utf8' });
  const deny = run(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '~/.claude/.credentials.json' }, cwd: '/b' }));
  assert.equal(deny.status, 0);
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const allow = run(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'memory/index.md' }, cwd: '/b' }));
  assert.equal(allow.status, 0);
  assert.equal(allow.stdout, '');
  assert.equal(JSON.parse(run('not json').stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(JSON.parse(run('{}', []).stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('guard decisions: paths, links, patterns, ancestors, Bash and unknown tools', () => {
  const home = '/h';
  const cwd = '/mnt/archil/bots/b';
  const d = (tool_name, tool_input) => guardDecision({ tool_name, tool_input, cwd }, { home });
  for (const [tool, input] of [
    ['Read', { file_path: '~/.claude/.credentials.json' }],
    ['Read', { file_path: '/h/.claude/.credentials.json' }],
    ['Read', { file_path: '../../../../h/./.claude/x' }],
    ['Read', { file_path: '/h/.claude.json' }],
    ['Edit', { file_path: '~/.claude/settings.json', old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: '/h/.claude/x', content: '' }],
    ['Grep', { pattern: 'token', path: '/' }],
    ['Grep', { pattern: 'token', path: '/h' }],
    ['Glob', { pattern: '/h/.cl*/*' }],
    ['Glob', { pattern: '~/.cl*' }],
    ['Glob', { pattern: '*/../../../../h/.claude/*' }],
    ['Glob', { pattern: '.credentials.json', path: '~/.claude' }],
    ['Bash', { command: 'cat ~/.claude/.credentials.json' }],
    ['Bash', { command: 'grep -r token /h/.CLAUDE' }],
    ['mcp__files__read', { p: '/h/.claude/.credentials.json' }],
  ]) {
    assert.ok(d(tool, input), `${tool} ${JSON.stringify(input)} should be denied`);
  }
  for (const [tool, input] of [
    ['Read', { file_path: 'memory/index.md' }],
    ['Read', { file_path: '/h/.claude.jsonx' }],
    ['Grep', { pattern: '/' }],
    ['Grep', { pattern: 'x', glob: '*.md' }],
    ['Glob', { pattern: '**/*.md' }],
    ['Bash', { command: 'ls workspace' }],
    ['mcp__x__y', { p: '/' }],
    ['WebSearch', { query: 'weather' }],
  ]) {
    assert.equal(d(tool, input), null, `${tool} ${JSON.stringify(input)} should be left to Claude Code`);
  }
  assert.ok(guardDecision(null, { home }));
  assert.ok(guardDecision({ tool_name: 'Read', tool_input: { file_path: 5 }, cwd }, { home }));
});

test('settings: a custom allow list replaces the default; the login deny rules stay', () => {
  const s = buildSettings({ botDir: '/b', userDir: '/u', homeDir: '/h', hookCommand: 'x', allow: ['Read'] });
  assert.deepEqual(s.permissions.allow, ['Read']);
  assert.ok(s.permissions.deny.includes('Read(~/.claude/**)'));
  assert.ok(s.permissions.deny.includes('Read(//h/.claude/**)'));
});

test('(d) child output is persisted only through the allowlist: no tool inputs or results, stderr, raw lines, thinking or error text', () =>
  withEnv(async (env) => {
    await writeFile(path.join(env.botDir, 'workspace', 'notes.txt'), 'SENSITIVE-TOOL-RESULT from a file the bot read\n');
    const { result, texts } = await runFixture(env, 'sensitive', { runId: 'r-sens' });
    assert.equal(result.status, 'failed');
    const dir = path.join(env.botDir, 'runs', 'r-sens');
    assert.deepEqual(await filesContaining(dir, 'SENSITIVE'), []);
    assert.ok(!JSON.stringify({ result, texts }).includes('SENSITIVE'));
    // What is kept: event types, tool names and ids, result sizes, and the outcome.
    const lines = await readLines(path.join(dir, 'transcript.jsonl'));
    assert.deepEqual(lines.find((l) => l.event?.type === 'assistant').event.content, [{ type: 'tool_use', id: 'toolu_fake_1', name: 'Read' }]);
    assert.equal(lines.find((l) => l.unparsed).unparsed.bytes, 'SENSITIVE-UNPARSED not json at all'.length);
  }));

test('apiEnv only takes the API key and base URL', () =>
  withEnv(async (env) => {
    await assert.rejects(runFixture(env, 'success', { apiEnv: { PATH: '/evil' } }), /apiEnv may only set/);
    const { fake } = await runFixture(env, 'success', { apiEnv: { ANTHROPIC_API_KEY: 'placeholder', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } });
    const childEnv = (await fake.args()).env;
    assert.equal(childEnv.ANTHROPIC_API_KEY, 'placeholder');
    assert.equal(childEnv.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1');
  }));
