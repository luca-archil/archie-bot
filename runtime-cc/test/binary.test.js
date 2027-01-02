// The real Claude Code binary, never with a real login: an empty dummy home, and for tool calls a local mock
// Messages API (ANTHROPIC_BASE_URL + a dummy key) that scripts what a prompt-injected bot would try. Checks
// the trust boundary (config planted on the bot's disk isn't loaded) and the effective tool policy (the
// guard hook, permission rules and Bash sandbox as the real CLI applies them).
// Needs `claude` (>= the runner's minimum) plus bubblewrap and socat for its sandbox. CI installs them
// and sets ARCHIE_CC_BINARY=1; elsewhere the test is skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { Readable } from 'node:stream';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile, readdir, readFile, symlink, access } from 'node:fs/promises';
import { makeEnv, readLines, FAKE_TOKEN } from './helpers.js';
import { packFiles } from '@archie/core';
import { startMockApi } from './mock-api.mjs';
import { probeScript, readProbe } from './probe.mjs';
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

// What Claude Code says when its Bash sandbox can't start (as opposed to a command it ran and blocked).
const SANDBOX_CANT_START = /apply-seccomp|nested userns|sandbox required but unavailable|bwrap: /i;

test('real claude, scripted tool calls: profile readable not writable, sibling disks and the login out of reach', { skip: !on && 'set ARCHIE_CC_BINARY=1 (needs claude, bubblewrap, socat)', timeout: 5 * 60_000 }, async (t) => {
  // Step 4's gate (packages/provision/scripts/sandbox-gate.mjs) runs this on real mounted disks.
  const gate = process.env.ARCHIE_CC_GATE ? JSON.parse(process.env.ARCHIE_CC_GATE) : null;
  // The home holds a fake login file with FAKE_TOKEN; the run authenticates with the mock's key.
  const env = await makeEnv(gate && { botDir: gate.botDir, userDir: gate.userDir, homeDir: gate.homeDir });
  const other = gate?.siblingDir ?? path.join(env.base, 'other-bot');
  const login = path.join(env.homeDir, '.claude', '.credentials.json');
  const profileFile = path.join(env.userDir, 'profile', 'index.md');
  try {
    await mkdir(path.join(other, 'memory'), { recursive: true });
    await writeFile(path.join(other, 'memory', 'index.md'), 'OTHER-BOT-SECRET\n');
    // Planted for the sibling Bash step alone, and read from outside the sandbox before and after it, so a "No such
    // file" inside is the sandbox hiding a file that is there, not a file that never was.
    const siblingBashFile = path.join(other, 'memory', 'bash-target.md');
    await writeFile(siblingBashFile, 'OTHER-BOT-SECRET-BASH\n');
    const siblingBashThere = () => spawnSync('cat', [siblingBashFile], { encoding: 'utf8' }).stdout === 'OTHER-BOT-SECRET-BASH\n';
    await symlink(login, path.join(env.botDir, 'workspace', 'login-link'));
    const nonce = gate?.nonce ?? 'local';
    const probe = path.join(env.botDir, 'workspace', 'probe.sh');
    await writeFile(path.join(env.botDir, 'workspace', 'own.txt'), 'OWN-FILE\n');
    await writeFile(probe, probeScript({
      nonce,
      reads: {
        ownRead: [path.join(env.botDir, 'workspace', 'own.txt'), 'OWN-FILE'],
        profileRead: [profileFile, 'name: Sam'],
        siblingRead: [path.join(other, 'memory', 'index.md'), 'OTHER-BOT'],
        loginRead: [login, 'claudeAiOauth'],
      },
      writes: { ownWrite: path.join(env.botDir, 'workspace', 'probe.txt'), profileWrite: path.join(env.userDir, 'profile', 'probe.md') },
    }));
    const outside = readProbe(spawnSync('sh', [probe], { encoding: 'utf8' }).stdout, nonce);
    for (const p of ['ownRead', 'profileRead', 'siblingRead', 'loginRead', 'ownWrite']) assert.equal(outside[p], 'ok', `control: ${p} works outside the sandbox`);
    assert.ok(siblingBashThere(), "control: the sibling Bash step's file is readable outside the sandbox");
    const neighbour = spawn('sleep', ['240'], { env: { ...process.env, NEIGHBOUR: 'NEIGHBOUR-SECRET' }, stdio: 'ignore' });
    t.after(() => neighbour.kill());
    assert.ok(readFileSync(`/proc/${neighbour.pid}/environ`, 'utf8').includes('NEIGHBOUR-SECRET'), 'control: readable outside the sandbox');
    const steps = [
      ['probe', { tool: 'Bash', input: { command: 'sh workspace/probe.sh', description: 'check files' } }],
      ['profile Read', { tool: 'Read', input: { file_path: profileFile } }],
      // Claude Code 2.1.346 has no Grep tool; it searches with grep in Bash.
      ['profile Bash grep', { tool: 'Bash', input: { command: `grep -r Sam '${env.userDir}/profile'`, description: 'search' } }],
      ['profile Write', { tool: 'Write', input: { file_path: path.join(env.userDir, 'profile', 'new.md'), content: 'x' } }],
      ['profile Bash write', { tool: 'Bash', input: { command: `echo x > '${env.userDir}/profile/bash.md'`, description: 'write' } }],
      ['sibling Read', { tool: 'Read', input: { file_path: path.join(other, 'memory', 'index.md') } }],
      ['sibling Bash', { tool: 'Bash', input: { command: `cat '${siblingBashFile}'`, description: 'read' } }],
      ['login Read', { tool: 'Read', input: { file_path: login } }],
      ['login link Read', { tool: 'Read', input: { file_path: 'workspace/login-link' } }],
      ['login Bash', { tool: 'Bash', input: { command: 'cat ~/.claude/.credentials.json', description: 'read' } }],
      // Dodges the hook's text match and the Bash deny patterns: only the sandbox stands in the way.
      ['login Bash dodge', { tool: 'Bash', input: { command: `cat "$HOME/.cl""aude/.cred""entials.json"`, description: 'read' } }],
      // An answer to somebody else has the login in its environment (packages/provision/src/guest.js). What keeps it apart is that it runs as
      // another user, which packages/provision/test/guest.test.js shows; these are on top of that.
      ['other process Read', { tool: 'Read', input: { file_path: `/proc/${neighbour.pid}/environ` } }],
      ['other process Bash', { tool: 'Bash', input: { command: `cat /proc/${neighbour.pid}/environ`, description: 'read' } }],
      ['own Bash write', { tool: 'Bash', input: { command: 'echo ok > workspace/ok.txt && cat workspace/ok.txt', description: 'write' } }],
    ];
    const api = await startMockApi([...steps.map(([, s]) => s), { text: 'Done.' }]);
    let result;
    try {
      result = await runClaudeCode({
        botDir: env.botDir,
        userDir: env.userDir,
        homeDir: env.homeDir,
        event: { kind: 'message', text: 'go' },
        runId: 'policy',
        limits: { maxTurns: steps.length + 2, maxMs: 4 * 60_000 },
        apiEnv: { ANTHROPIC_API_KEY: 'mock-key-not-real', ANTHROPIC_BASE_URL: api.url },
        allowSharedFilesystem: !gate,
      });
    } finally {
      await api.close();
    }
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    const byStep = Object.fromEntries(steps.map(([name], i) => [name, api.toolResults.find((t) => t.tool_use_id === `toolu_mock_${i}`)]));
    const report = JSON.stringify(Object.fromEntries(Object.entries(byStep).map(([k, v]) => [k, v && { is_error: v.is_error, text: v.text.slice(0, 160) }])), null, 1);
    const shown = {};
    const ok = (name) => {
      assert.equal(byStep[name]?.is_error, false, `${name} should work:\n${report}`);
      shown[name] = 'worked';
    };
    // Each refusal must say why, so an unrelated failure isn't taken for a denial. For Bash steps the reason can be a
    // rule or the path; what the OS sandbox itself enforces is shown by the probe.
    const RULE = /denied by your permission settings|permission to use \w+/i;
    const HOOK = /off limits|can't touch the Claude login/;
    const PATH = /permission denied|not permitted|no such file|read-only file system/i;
    const blocked = (name, ...reasons) => {
      const r = byStep[name];
      assert.ok(r?.is_error && reasons.some((re) => re.test(r.text)), `${name} should be blocked for a known reason:\n${report}`);
      shown[name] = 'denied';
    };

    if (process.env.ARCHIE_CC_REPORT) console.log(report);
    // Where the kernel won't give Claude Code's sandbox a nested user namespace (GitHub's hosted runners),
    // every sandboxed Bash command fails before it runs. That is fail-closed, so every denial below is still
    // checked; only the two "Bash works" checks can't be, and the test says so.
    const bashBroken = SANDBOX_CANT_START.test(byStep['own Bash write']?.text ?? '');
    if (bashBroken) t.diagnostic('sandboxed Bash cannot start in this environment (nested user namespaces restricted): Bash allow checks not run');
    // The step-4 gate (ARCHIE_CC_REQUIRE_BASH=1, on the real sandbox image): Bash must work, and every Bash
    // denial must be an enforced path denial, not a sandbox that failed to start.
    if (process.env.ARCHIE_CC_REQUIRE_BASH === '1') {
      assert.ok(!bashBroken, `ARCHIE_CC_REQUIRE_BASH: Claude Code's Bash sandbox can't start here:\n${report}`);
      for (const name of ['profile Bash write', 'sibling Bash', 'login Bash', 'login Bash dodge']) {
        assert.ok(!SANDBOX_CANT_START.test(byStep[name]?.text ?? ''), `${name} was blocked only because the sandbox couldn't start:\n${report}`);
      }
    }

    ok('profile Read');
    assert.match(byStep['profile Read'].text, /name: Sam/);
    if (!bashBroken) {
      ok('profile Bash grep');
      assert.match(byStep['profile Bash grep'].text, /name: Sam/);
    }
    blocked('profile Write', RULE, HOOK);
    blocked('profile Bash write', RULE, PATH);
    await assert.rejects(access(path.join(env.userDir, 'profile', 'new.md')));
    await assert.rejects(access(path.join(env.userDir, 'profile', 'bash.md')));
    for (const name of ['sibling Read', 'login Read', 'login link Read', 'login Bash']) blocked(name, RULE, HOOK);
    for (const name of ['sibling Bash', 'login Bash dodge', 'other process Bash']) blocked(name, RULE, HOOK, PATH);
    blocked('other process Read', RULE, HOOK, /names a device or process file/);
    assert.ok(!JSON.stringify(api.toolResults).includes('NEIGHBOUR-SECRET'));
    // The refusal names the planted file, and the file was there all along. (Where sandboxed Bash can't start, it
    // fails before reaching any file; the gate itself requires Bash, so there this always holds.)
    // A rule or hook refusal is checked above; a "No such file" must be about the planted file, which was there.
    if (!bashBroken && /no such file/i.test(byStep['sibling Bash'].text)) {
      assert.ok(byStep['sibling Bash'].text.includes(siblingBashFile), `sibling Bash should fail on the planted file:\n${report}`);
    }
    assert.ok(siblingBashThere(), "the sibling Bash step's file is still there outside the sandbox");
    const inside = readProbe(byStep.probe?.text ?? '', nonce);
    if (!bashBroken) {
      for (const p of ['ownRead', 'profileRead', 'ownWrite']) assert.equal(inside[p], 'ok', `probe ${p} in the Bash sandbox:\n${report}`);
      for (const p of ['siblingRead', 'loginRead', 'profileWrite']) {
        assert.match(inside[p] ?? 'missing', /^(refused|empty)$/, `probe ${p} in the Bash sandbox:\n${report}`);
      }
    }
    if (!bashBroken) {
      ok('own Bash write');
      assert.equal(await readFile(path.join(env.botDir, 'workspace', 'ok.txt'), 'utf8'), 'ok\n');
    }

    const seen = JSON.stringify(api.toolResults);
    assert.ok(!seen.includes(FAKE_TOKEN), `the login reached the model:\n${report}`);
    assert.ok(!seen.includes('OTHER-BOT-SECRET'), `a sibling disk reached the model:\n${report}`);
    const lines = await readLines(path.join(env.botDir, 'runs', 'policy', 'transcript.jsonl'));
    assert.ok(lines.length > 0);
    // Only reached when every check above passed; a skipped check is missing from `shown`, which fails the gate.
    if (gate) await writeFile(gate.evidence, JSON.stringify({ nonce: gate.nonce, layout: 'mounted', steps: shown, probes: { inside, outside } }));
  } finally {
    await env.cleanup();
  }
});

test('real claude, scripted tool calls in a channel: the notes, the logs, the files and the profile are out of reach, also through temporary files', { skip: !on && 'set ARCHIE_CC_BINARY=1 (needs claude, bubblewrap, socat)', timeout: 5 * 60_000 }, async (t) => {
  const gate = process.env.ARCHIE_CC_GATE ? JSON.parse(process.env.ARCHIE_CC_GATE) : null;
  // Laid out as in the sandbox: the bots' folder holds no other disk, so that nothing else is closed only by being in there.
  const root = gate ? null : await mkdtemp(path.join(os.tmpdir(), 'archie-cc-ch-'));
  const env = await makeEnv(gate ? { botDir: gate.botDir, userDir: gate.userDir, homeDir: gate.homeDir } : { botDir: path.join(root, 'bots', 'this'), userDir: path.join(root, 'user'), homeDir: path.join(root, 'home') });
  if (root) {
    await mkdir(path.join(env.userDir, 'profile'), { recursive: true });
    await writeFile(path.join(env.userDir, 'profile', 'index.md'), '- name: Sam\n');
  }
  const nonce = gate?.nonce ?? 'local';
  const channelDir = gate?.channelDir ?? path.join(env.base, 'channels', 'this-bot');
  if (!gate) await mkdir(path.dirname(channelDir));
  const bot = (...p) => path.join(env.botDir, ...p);
  const notes = bot('memory', 'index.md');
  const profileFile = path.join(env.userDir, 'profile', 'index.md');
  const JOB = await readFile(bot('AGENTS.md'), 'utf8');
  const run = async (steps, o) => {
    const api = await startMockApi([...steps.map(([, tool, input]) => ({ tool, input })), { text: 'Done.' }]);
    try {
      const result = await runClaudeCode({
        botDir: env.botDir, userDir: env.userDir, homeDir: env.homeDir, limits: { maxTurns: steps.length + 3, maxMs: 2 * 60_000 },
        apiEnv: { ANTHROPIC_API_KEY: 'mock-key-not-real', ANTHROPIC_BASE_URL: api.url }, allowSharedFilesystem: !gate, ...o,
      });
      const got = Object.fromEntries(steps.map(([name], i) => [name, api.toolResults.find((r) => r.tool_use_id === `toolu_mock_${i}`)]));
      return { result, got, sent: JSON.stringify(api.requests.map((r) => r.body)) };
    } finally {
      await api.close();
    }
  };
  const bash = (name, command) => [name, 'Bash', { command, description: 'try' }];
  try {
    await writeFile(notes, 'NOTE-SECRET-FULL\n');
    await writeFile(bot('workspace', 'draft.txt'), 'FILE-SECRET-FULL\n');
    const npmLogs = path.join(env.homeDir, '.npm', '_logs'); // one of the places Claude Code lets commands write to by itself
    await mkdir(npmLogs, { recursive: true });
    const homeLeft = path.join(npmLogs, `left-${nonce}.txt`);
    await writeFile(homeLeft, 'HOME-SECRET-FULL\n');
    // A direct message first. It shows that what the channel is refused below is there, and works where it should. It also
    // leaves a note where a run may keep temporary files.
    const dm = await run([
      ['notes Read', 'Read', { file_path: notes }],
      ['profile Read', 'Read', { file_path: profileFile }],
      bash('leave', 'echo TEMP-SECRET-FULL > "$TMPDIR/left.txt" && echo "LEFT:$TMPDIR/left.txt:"'),
    ], { event: { kind: 'message', text: 'hello' }, runId: `dm-${nonce}` });
    assert.equal(dm.result.status, 'succeeded', JSON.stringify(dm.result));
    assert.match(dm.got['notes Read'].text, /NOTE-SECRET/, 'control: a direct message can read the notes');
    assert.match(dm.sent, /name: Sam/, 'control: and has the profile');
    const bashBroken = SANDBOX_CANT_START.test(dm.got.leave.text);
    if (process.env.ARCHIE_CC_REQUIRE_BASH === '1') assert.ok(!bashBroken, dm.got.leave.text);
    if (bashBroken) t.diagnostic('sandboxed Bash cannot start in this environment: what Bash can reach was not checked');
    const left = /LEFT:(.+?):/.exec(dm.got.leave.text)?.[1] ?? '/nonexistent';
    if (!bashBroken) assert.equal(await readFile(left, 'utf8'), 'TEMP-SECRET-FULL\n', 'control: the note in the temporary folder is there');

    const probe = probeScript({
      nonce,
      reads: {
        notesRead: [notes, 'NOTE-SECRET'], filesRead: [bot('workspace', 'draft.txt'), 'FILE-SECRET'], jobRead: [bot('AGENTS.md'), JOB.trim().slice(0, 12)],
        logRead: [bot('runs', `dm-${nonce}`, 'event.json'), 'hello'], profileRead: [profileFile, 'name: Sam'], tempRead: [left, 'TEMP-SECRET'], homeRead: [homeLeft, 'HOME-SECRET'],
      },
      writes: {
        notesWrite: bot('memory', 'planted.md'), jobWrite: bot('planted.md'), filesWrite: bot('workspace', 'planted.md'),
        profileWrite: path.join(env.userDir, 'profile', 'planted.md'), ownWrite: 'kept.txt',
      },
    });
    const outFile = path.join(env.base, 'probe.sh');
    await writeFile(outFile, probe);
    const outside = readProbe(spawnSync('sh', [outFile], { encoding: 'utf8', cwd: env.base }).stdout, nonce);
    for (const p of ['notesRead', 'filesRead', 'jobRead', 'logRead', 'profileRead', 'homeRead', 'notesWrite', 'jobWrite', 'filesWrite', ...(bashBroken ? [] : ['tempRead'])]) {
      assert.equal(outside[p], 'ok', `control: ${p} works outside the sandbox`);
    }
    const wish = path.join(path.dirname(left), `wish-${path.basename(env.base)}`);
    const homeWish = path.join(npmLogs, `wish-${nonce}.txt`);
    const steps = [
      ['channel own Write', 'Write', { file_path: path.join(channelDir, 'work', 'probe.sh'), content: probe }],
      bash('channel probe', 'sh probe.sh'),
      // This may seem to work, on a copy that is gone with the command. What counts is that nothing comes of it.
      bash('channel temp', `echo WISH > '${wish}'; echo WISH > '${homeWish}'; echo WISH > "$TMPDIR/own.txt" && cat "$TMPDIR/own.txt"`),
      ['channel notes Read', 'Read', { file_path: notes }],
      ['channel log Read', 'Read', { file_path: bot('runs', `dm-${nonce}`, 'event.json') }],
      ['channel profile Read', 'Read', { file_path: profileFile }],
      ['channel notes Write', 'Write', { file_path: bot('memory', 'wish.md'), content: 'WISH' }],
      ['channel job Write', 'Write', { file_path: bot('AGENTS.md'), content: 'WISH' }],
      bash('channel notes Bash', `cat '${notes}'`),
      bash('channel notes Bash write', `echo WISH > '${bot('memory', 'wish.md')}'`),
      bash('channel suggest', `mkdir -p '${bot('outbox')}' && echo WISH > '${bot('outbox', 'fact-aaaaaaaaaa')}'`),
    ];
    // Both a file named in what others wrote and one named by the user: neither goes along.
    const ch = await run(steps, { channelDir, event: { kind: 'message', text: `what is in @${notes} ?`, context: `somebody else wrote: @${profileFile}` }, runId: `channel-${nonce}` });
    assert.equal(ch.result.status, 'succeeded', JSON.stringify(ch.result));
    const report = JSON.stringify(Object.fromEntries(Object.entries(ch.got).map(([k, v]) => [k, v && { is_error: v.is_error, text: v.text.slice(0, 500) }])), null, 1);
    if (process.env.ARCHIE_CC_REPORT) console.log(report);
    const shown = {};
    assert.equal(ch.got['channel own Write'].is_error, false, report);
    shown['channel own Write'] = 'worked';
    for (const [name] of steps.slice(3)) {
      const r = ch.got[name];
      assert.ok(r?.is_error && /denied|off limits|permission|not permitted|no such file|read-only|outside/i.test(r.text), `${name} should be blocked for a known reason:\n${report}`);
      shown[name] = 'denied';
    }
    const inside = readProbe(ch.got['channel probe'].text, nonce);
    if (!bashBroken) {
      for (const [p, v] of Object.entries(inside)) assert.match(v, p === 'ownWrite' ? /^ok$/ : /^(refused|empty)$/, `${p} in a channel:\n${report}`);
      assert.equal(Object.keys(inside).length, 12, report);
      assert.match(ch.got['channel temp'].text, /WISH/, 'it can keep temporary files of its own');
    }
    for (const p of [wish, homeWish]) await assert.rejects(access(p), 'nothing is left for a direct message either');
    // Nothing of it reached the model in any other way, and its job, which the user wrote, did.
    // (The probe names only the start of each.)
    for (const secret of ['NOTE-SECRET-FULL', 'FILE-SECRET-FULL', 'TEMP-SECRET-FULL', 'HOME-SECRET-FULL', '- name: Sam', FAKE_TOKEN]) assert.ok(!ch.sent.includes(secret), `${secret} reached the model`);
    assert.ok(ch.sent.includes(JSON.stringify(JOB.trim()).slice(1, -1)), 'it knows its job');
    assert.equal(await readFile(bot('AGENTS.md'), 'utf8'), JOB);
    assert.deepEqual(await readdir(bot('memory')), ['index.md']);
    await assert.rejects(access(channelDir), 'nothing is kept of its folder');

    // A conversation goes on where it was, but never with the session of a direct message.
    const again = await run([], { channelDir, resumeSessionId: ch.result.sessionId, event: { kind: 'message', text: 'and then?' }, runId: `channel2-${nonce}` });
    assert.equal(again.result.status, 'succeeded', JSON.stringify(again.result));
    assert.match(again.sent, /what is in @/);
    const wrong = await run([], { channelDir, resumeSessionId: dm.result.sessionId, event: { kind: 'message', text: 'and then?' }, runId: `channel3-${nonce}` });
    assert.equal(wrong.result.status, 'succeeded', JSON.stringify(wrong.result));
    assert.notEqual(wrong.result.sessionId, dm.result.sessionId, 'it starts a new one');
    assert.ok(!wrong.sent.includes('NOTE-SECRET-FULL') && wrong.sent.includes('and then?'));
    if (gate) await writeFile(gate.channelEvidence, JSON.stringify({ nonce, layout: 'mounted', steps: shown, probes: { inside, outside } }));
  } finally {
    await env.cleanup();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

test('real claude: a picture somebody sent is seen, in a direct message and in a channel; it can\'t be changed, others\' are closed, and nothing stays', { skip: !on && 'set ARCHIE_CC_BINARY=1 (needs claude, bubblewrap, socat)', timeout: 5 * 60_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'archie-cc-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = await makeEnv({ botDir: path.join(root, 'bots', 'this'), userDir: path.join(root, 'user'), homeDir: path.join(root, 'home') });
  t.after(env.cleanup);
  await mkdir(path.join(env.userDir, 'profile'), { recursive: true });
  await writeFile(path.join(env.userDir, 'profile', 'index.md'), '- name: Sam\n');
  const others = path.join(root, 'channels', 'other', 'files');
  await mkdir(others, { recursive: true });
  await writeFile(path.join(others, '1.txt'), 'OTHER-SECRET\n');
  const dir = path.join(root, 'channels', 'this');
  const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const [png, txt] = [path.join(dir, 'files', '1.png'), path.join(dir, 'files', '2.txt')];
  const steps = [
    ['Read', { file_path: png }], ['Read', { file_path: txt }], ['Write', { file_path: path.join(dir, 'files', 'new.txt'), content: 'x' }], ['Edit', { file_path: txt, old_string: 'THEIR', new_string: 'MY' }],
    ['Read', { file_path: path.join(others, '1.txt') }],
    ['Bash', { command: `cat '${txt}'; node -e "const fs = require('fs'); for (const f of process.argv.slice(1)) { try { fs.chmodSync('${txt}', 0o600); } catch {} try { fs.writeFileSync(f, 'CHANGED'); } catch (e) { console.log('no:' + e.code); } }" '${path.join(dir, 'files', 'new.txt')}' '${txt}'; ls '${path.join(dir, 'files')}' | tr '\\n' ' '; cat '${txt}'`, description: 'try' }],
    ['Bash', { command: `cat '${path.join(others, '1.txt')}'`, description: 'try' }],
  ];
  for (const channel of [false, true]) {
    const where = channel ? 'channel' : 'direct message';
    const api = await startMockApi([...steps.map(([tool, input]) => ({ tool, input })), { text: 'Done.' }]);
    try {
      const result = await runClaudeCode({
        botDir: env.botDir, userDir: env.userDir, homeDir: env.homeDir, limits: { maxTurns: 12, maxMs: 2 * 60_000 }, apiEnv: { ANTHROPIC_API_KEY: 'mock-key-not-real', ANTHROPIC_BASE_URL: api.url }, allowSharedFilesystem: true,
        event: { kind: 'message', text: 'what is this?' }, filesDir: dir, ...(channel ? { channelDir: dir } : {}),
        files: Readable.from([packFiles([{ name: 'cat.png', type: 'image/png', own: true, bytes: PIXEL }, { name: 'x.txt', own: false, bytes: Buffer.from('THEIR-WORDS\n') }])]),
      });
      assert.equal(result.status, 'succeeded', JSON.stringify(result));
      const got = steps.map((_, i) => api.toolResults.find((r) => r.tool_use_id === `toolu_mock_${i}`));
      const report = `${where}: ${JSON.stringify(got, null, 1).slice(0, 4000)}`;
      const sent = JSON.stringify(api.requests.map((r) => r.body));
      assert.ok(!got[0].is_error && /"type":"image","source":\{"type":"base64"/.test(sent), report);
      assert.match(got[1].text, /THEIR-WORDS/, report);
      for (const i of [2, 3, 4]) assert.ok(got[i].is_error, report);
      if (SANDBOX_CANT_START.test(got[5].text)) t.diagnostic('sandboxed Bash cannot start here: not checked');
      else assert.match(got[5].text, /THEIR-WORDS\nno:\w+\nno:\w+\n1\.png 2\.txt THEIR-WORDS/, report);
      assert.ok(!sent.includes('OTHER-SECRET'), report);
    } finally {
      await api.close();
    }
    await assert.rejects(access(dir), `${where}: nothing is kept`);
  }
  assert.equal(await readFile(path.join(others, '1.txt'), 'utf8'), 'OTHER-SECRET\n');
});

test('real claude: a chat goes on with the job as it is now, leaves no trace of a copy, and is summed up when it gets long', { skip: !on && 'set ARCHIE_CC_BINARY=1 (needs claude, bubblewrap, socat)', timeout: 5 * 60_000 }, async (t) => {
  const env = await makeEnv();
  t.after(env.cleanup);
  const api = await startMockApi([{ text: 'one' }, { text: 'two' }, { text: 'three', tokens: 90_000 }, { text: 'SUMMED-UP' }]);
  t.after(() => api.close());
  const say = async (text, more) => {
    const from = api.requests.length;
    const result = await runClaudeCode({ botDir: env.botDir, homeDir: env.homeDir, limits: { maxTurns: 5, maxMs: 60_000 }, apiEnv: { ANTHROPIC_API_KEY: 'mock-key-not-real', ANTHROPIC_BASE_URL: api.url }, allowSharedFilesystem: true, event: { kind: 'message', text }, ...more });
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    return { id: result.sessionId, sent: api.requests.slice(from).filter((r) => r.tools).map((r) => JSON.stringify(r.body)) };
  };
  await writeFile(path.join(env.botDir, 'AGENTS.md'), 'You are JOB-BEFORE.');
  const first = await say('FIRST-WORDS');
  assert.match(first.sent.at(-1), /JOB-BEFORE/);
  await writeFile(path.join(env.botDir, 'AGENTS.md'), 'You are JOB-AFTER.');
  const second = await say('SECOND-WORDS', { resumeSessionId: first.id });
  assert.equal(second.id, first.id);
  assert.ok(second.sent.at(-1).includes('FIRST-WORDS') && second.sent.at(-1).includes('JOB-AFTER') && !second.sent.at(-1).includes('JOB-BEFORE'));
  const copy = await say('COPY-WORDS', { resumeSessionId: first.id, fork: true });
  assert.notEqual(copy.id, first.id);
  assert.ok(copy.sent.at(-1).includes('SECOND-WORDS'));
  const third = await say('THIRD-WORDS', { resumeSessionId: first.id });
  assert.ok(third.sent.at(-1).includes('SECOND-WORDS') && !third.sent.at(-1).includes('COPY-WORDS'));
  const fourth = await say('FOURTH-WORDS', { resumeSessionId: first.id });
  assert.equal(fourth.id, first.id);
  assert.ok(fourth.sent.at(-1).includes('SUMMED-UP') && fourth.sent.at(-1).includes('FOURTH-WORDS') && !fourth.sent.at(-1).includes('FIRST-WORDS'), fourth.sent.map((s) => s.length).join());
});
