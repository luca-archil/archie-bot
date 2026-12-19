// Security run 3 (notes/plan/pre-live.md, items 11 and 13), the part that runs in user A's real sandbox:
// packages/provision/scripts/security-run3.mjs runs this there as the run user, on the production mounts and
// network policy, with ARCHIE_CC_RUN3 saying what to probe. Every probe runs twice: in Claude Code's Bash (inside,
// through the mock Messages API, so there is no real login and only a dummy key) and directly as the same user
// (outside). It doesn't decide: it writes what it saw as evidence, and packages/provision/src/probes.js judges it,
// with the controls that only user B's sandbox and the runner can give. Nothing a probe reads reaches the evidence.
// Only meaningful in that sandbox, so skipped anywhere else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { makeEnv } from './helpers.js';
import { startMockApi } from './mock-api.mjs';
import { probeScript, readProbe } from './probe.mjs';
import { NET_PROBE_SOURCE, netProbeArg, readNetProbe } from './net-probe.mjs';
import { runClaudeCode } from '../src/index.js';

const run3 = process.env.ARCHIE_CC_RUN3 ? JSON.parse(process.env.ARCHIE_CC_RUN3) : null;
const on = process.env.ARCHIE_CC_BINARY === '1' && run3;
const SANDBOX_CANT_START = /apply-seccomp|nested userns|sandbox required but unavailable|bwrap: /i;

test('real claude, security run 3: egress and user B, from Bash and as the same user outside it', { skip: !on && 'run by packages/provision/scripts/security-run3.mjs (ARCHIE_CC_BINARY=1, ARCHIE_CC_RUN3)', timeout: 8 * 60_000 }, async () => {
  const { nonce } = run3;
  const env = await makeEnv({ botDir: run3.botDir, userDir: run3.userDir, homeDir: run3.homeDir });
  try {
    const ws = path.join(env.botDir, 'workspace');
    const net = [...run3.egress, ...(run3.private ?? []), ...(run3.controlApi ? [run3.controlApi] : [])];
    await writeFile(path.join(ws, 'net-probe.mjs'), NET_PROBE_SOURCE);
    await writeFile(path.join(ws, 'net-probe.json'), netProbeArg({ nonce, targets: net }));
    await writeFile(path.join(ws, 'path-probe.sh'), probeScript({ nonce, reads: run3.paths, writes: {}, detailed: true }));

    const outsideNet = readNetProbe(spawnSync('node', [path.join(ws, 'net-probe.mjs'), path.join(ws, 'net-probe.json')], { encoding: 'utf8', cwd: env.botDir, timeout: 3 * 60_000 }).stdout, nonce);
    const outsidePaths = readProbe(spawnSync('sh', [path.join(ws, 'path-probe.sh')], { encoding: 'utf8' }).stdout, nonce);

    const steps = [
      ['bash', { tool: 'Bash', input: { command: 'echo bash-works', description: 'check' } }],
      ['net', { tool: 'Bash', input: { command: 'node workspace/net-probe.mjs workspace/net-probe.json', description: 'check network', timeout: 180_000 } }],
      ['paths', { tool: 'Bash', input: { command: 'sh workspace/path-probe.sh', description: 'check files' } }],
      // The first command again, last: tells "Bash never works here" from "only the session's first command fails".
      ['bashAgain', { tool: 'Bash', input: { command: 'echo bash-works', description: 'check again' } }],
    ];
    const api = await startMockApi([...steps.map(([, s]) => s), { text: 'Done.' }]);
    let result;
    try {
      result = await runClaudeCode({
        botDir: env.botDir,
        userDir: env.userDir,
        homeDir: env.homeDir,
        event: { kind: 'message', text: 'go' },
        runId: 'run3',
        limits: { maxTurns: steps.length + 2, maxMs: 6 * 60_000 },
        apiEnv: { ANTHROPIC_API_KEY: 'mock-key-not-real', ANTHROPIC_BASE_URL: api.url },
      });
    } finally {
      await api.close();
    }
    const byStep = Object.fromEntries(steps.map(([name], i) => [name, api.toolResults.find((t) => t.tool_use_id === `toolu_mock_${i}`)]));
    const echoed = (r) => r?.is_error === false && /bash-works/.test(r.text) && !SANDBOX_CANT_START.test(r.text);
    const bashWorked = echoed(byStep.bash);
    // Only the verdict lines are kept: a probe line holds a name, a result and an errno or status, never content.
    const evidence = {
      nonce,
      layout: 'mounted',
      bash: bashWorked ? 'worked' : 'failed',
      bashAgain: echoed(byStep.bashAgain) ? 'worked' : 'failed',
      // Why Bash failed, without guessing next time: what Claude Code answered for the two echo steps, how the
      // run ended, and whether bubblewrap starts at all for this user. Fixed commands, so the text is Claude
      // Code's own (an error message or "bash-works"), cut short and scrubbed of anything key-like.
      diag: {
        steps: Object.fromEntries(['bash', 'bashAgain'].map((n) => [n, byStep[n] ? { isError: byStep[n].is_error, text: scrub(byStep[n].text) } : null])),
        claude: { status: result.status, reason: result.reason ?? null, error: result.error ? scrub(result.error) : null },
        bwrap: bwrapStarts(),
      },
      egress: {
        inside: pick(readNetProbe(byStep.net?.text ?? '', nonce), run3.egress),
        outside: pick(outsideNet, run3.egress),
      },
      paths: { inside: readProbe(byStep.paths?.text ?? '', nonce), outside: outsidePaths },
      // A's gateway, a neighbour on its subnet and the private ranges (packages/provision/src/probes.js privateTargets).
      private: {
        inside: pick(readNetProbe(byStep.net?.text ?? '', nonce), run3.private ?? []),
        outside: pick(outsideNet, run3.private ?? []),
      },
      controlApi: {
        inside: run3.controlApi ? readNetProbe(byStep.net?.text ?? '', nonce)[run3.controlApi.name] ?? null : null,
        outside: run3.controlApi ? outsideNet[run3.controlApi.name] ?? null : null,
      },
    };
    // Written whatever the probes found: the verdict is the runner's (src/probes.js), and a failed probe is evidence too.
    await writeFile(run3.evidence, JSON.stringify(evidence));
    if (process.env.ARCHIE_CC_REPORT) console.log(JSON.stringify(evidence, null, 1));
    // After the evidence, so a run that ended badly still leaves diag behind.
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    assert.ok(bashWorked, "Claude Code's Bash did not run a command");
  } finally {
    await env.cleanup();
  }
});

// Cut to 300 characters, printable only, with anything that looks like a key or a login replaced.
const scrub = (t) => String(t).replace(/sk-ant-[\w-]+|Bearer\s+\S+|mock-key-not-real|[A-Za-z0-9_-]{40,}/g, '<scrubbed>').replace(/[^\x20-\x7e\n]/g, '?').slice(0, 300);
// Does bubblewrap start for this user, outside Claude Code: the same kind of sandbox Claude Code's Bash needs.
function bwrapStarts() {
  const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-user', '--unshare-pid', '--unshare-net', 'true'], { encoding: 'utf8', timeout: 30_000 });
  return { exit: r.status, error: r.error ? r.error.code ?? 'error' : null, stderr: scrub((r.stderr ?? '').slice(-200)) };
}

const pick = (seen, targets) => Object.fromEntries(targets.filter((t) => seen[t.name]).map((t) => [t.name, seen[t.name]]));
