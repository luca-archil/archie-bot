#!/usr/bin/env node
// Step 4's hard gate: does Claude Code's Bash sandbox work inside the real per-user sandbox image?
//
// Builds the image (or uses ARCHIE_SANDBOX_IMAGE_ID), starts a throwaway sandbox from it, and runs step 3's
// mock-API policy test there as the run user, with ARCHIE_CC_REQUIRE_BASH=1: it passes only if sandboxed Bash
// runs (profile grep, own-disk write) and the login-file, sibling-disk and profile-write denials are enforced
// path denials, not a sandbox that failed to start. No real Claude login is used: the test talks to a local
// mock Messages API with a dummy key. The sandbox is deleted afterwards.
//
//   ARCHIL_API_KEY=… ARCHIL_REGION=aws-us-east-1 node packages/provision/scripts/sandbox-gate.mjs [--out FILE]
// Exit code 0 = gate passed.
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createArchilApi, buildSandboxImage, DEFAULT_NETWORK, RUN_USER } from '../src/index.js';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const log = [];
const say = (s) => { log.push(s); process.stdout.write(s + '\n'); };

if (!process.env.ARCHIL_API_KEY || !process.env.ARCHIL_REGION) {
  console.error('sandbox-gate: needs ARCHIL_API_KEY and ARCHIL_REGION (a test Archil account)');
  process.exit(2);
}
const api = await createArchilApi();
const imageId = process.env.ARCHIE_SANDBOX_IMAGE_ID || (say('building the sandbox image…'), await buildSandboxImage(api));
say(`image: ${imageId}`);
const tag = randomBytes(4).toString('hex');
const name = `archie-gate-${tag}`;
let sandbox;
let passed = false;

async function sh(argv, opts = {}) {
  const proc = await api.run(sandbox.id, argv, opts);
  const dec = new TextDecoder();
  for await (const { data } of proc.output) {
    const text = typeof data === 'string' ? data : dec.decode(data, { stream: true });
    for (const line of text.split('\n')) if (line) say(`  ${line}`);
  }
  return proc.wait();
}

try {
  sandbox = await api.createSandbox({
    name, imageId, vcpuCount: 2, memSizeMiB: 4096, maxTtlSeconds: 1800, onTimeout: 'delete',
    labels: { app: 'archie-bot', env: 'archie-gate', gate: tag }, network: DEFAULT_NETWORK,
  });
  say(`sandbox: ${sandbox.id} (${name})`);
  say('kernel and sandbox tools:');
  await sh(['sh', '-c', 'uname -r; bwrap --version; socat -V | head -1; claude --version; id'], { user: RUN_USER.name });
  say('policy test (ARCHIE_CC_REQUIRE_BASH=1):');
  const r = await sh(
    ['node', '--test', '--test-name-pattern', 'scripted tool calls', 'runtime-cc/test/binary.test.js'],
    {
      user: RUN_USER.name,
      cwd: '/opt/archie',
      env: { HOME: '/tmp/archie-gate-home', ARCHIE_CC_BINARY: '1', ARCHIE_CC_REQUIRE_BASH: '1', ARCHIE_CC_REPORT: '1' },
      timeoutSeconds: 600,
    },
  );
  passed = r.exitCode === 0;
  say(passed ? 'GATE PASSED' : `GATE FAILED (exit ${r.exitCode}, ${r.status})`);
} catch (err) {
  say(`GATE ERROR: ${err.message}`);
} finally {
  if (sandbox) {
    const s = await api.getSandbox(sandbox.id);
    if (s && s.name === name && s.labels.gate === tag) {
      if (s.status !== 'stopped' && s.status !== 'failed') await api.stopSandbox(s.id);
      await api.deleteSandbox(s.id);
      say(`deleted sandbox ${s.id}`);
    }
  }
  if (values.out) await writeFile(values.out, log.join('\n') + '\n');
}
process.exitCode = passed ? 0 : 1;
