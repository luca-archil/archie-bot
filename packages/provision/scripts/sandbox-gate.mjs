#!/usr/bin/env node
// Step 4's hard gate: does Claude Code's Bash sandbox hold inside the real per-user sandbox, on real disks?
//
// Provisions a throwaway user with two bots through the production code path (image, disks, mounts, network),
// then runs step 3's mock-API policy test there as the run user, on the production paths: the first bot is the
// one under test, the second its sibling, and the home disk holds a fake login. It passes only if the test
// leaves evidence (src/gate.js) that sandboxed Bash worked and every denial was enforced. No real Claude login:
// the test talks to a local mock Messages API with a dummy key. Then bin/check-tools shows, with a made-up grant, that a tool
// mounts and answers slowly, and that the bots' user can't read the grant. Then the sandbox is
// paused and resumed, and nothing of that tool may come back. Last, it is paused as direct tools leave one, with a made-up tool's rule
// and program, and the clean-up before the relay (clearTools) has to take both out. The recorded sandbox is stopped afterwards. Storage is retained.
//
// Run by shared-account.mjs, which puts a guard in front of Archil; it refuses to run without one.
// Exit code 0 = gate passed and its sandbox is inactive.
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
  createArchilApi, createProvisioner, createMemoryStore, namesFor, gateVerdict, channelVerdict, toolsVerdict, AFTER_PAUSE, pauseVerdict, withOldTool, hasOldTool, HOLDING, opensOnly, DEFAULT_NETWORK, CHANNEL_ROOT, GUEST, RUN_USER,
} from '../src/index.js';
import { withMountCheck } from './lib/mount-check.mjs';
import { stopRehearsalSandbox } from './lib/stop-rehearsal-sandbox.mjs';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const log = [];
const say = (s) => { log.push(s); process.stdout.write(s + '\n'); };

if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.ARCHIE_GUARD_URL ?? '') || !process.env.ARCHIE_SANDBOX_IMAGE_ID || !process.env.ARCHIE_IDS) {
  console.error('sandbox-gate: run it through shared-account.mjs');
  process.exit(2);
}
const api = withMountCheck(await createArchilApi({ baseUrl: process.env.ARCHIE_GUARD_URL }));
const names = namesFor('archie-gate');
const store = createMemoryStore();
const [userId, bot, sibling] = process.env.ARCHIE_IDS.split(',');
store.addUser(userId);
store.addBot(bot, userId);
store.addBot(sibling, userId);
const nonce = randomUUID();
const EVIDENCE = `/tmp/archie-gate-${nonce}.json`;
const CHANNEL_EVIDENCE = `/tmp/archie-gate-channel-${nonce}.json`;
let prov;
let passed = false;

async function sh(argv, { quiet = false, ...opts } = {}) {
  const { sandboxId } = await store.getUser(userId);
  const proc = await api.run(sandboxId, argv, { user: RUN_USER.name, ...opts });
  const dec = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const out = { stdout: '', stderr: '' };
  for await (const { stream, data } of proc.output) out[stream] += dec[stream].decode(data, { stream: true });
  if (!quiet) for (const line of (out.stdout + out.stderr).split('\n')) if (line) say(`  ${line}`);
  return { ...(await proc.wait()), stdout: out.stdout };
}

try {
  const imageId = process.env.ARCHIE_SANDBOX_IMAGE_ID;
  say(`image: ${imageId}`);
  prov = createProvisioner({ api, store, imageId, names, labels: { gate: nonce } });
  await prov.provisionUser(userId);
  await prov.seedProfile(userId, 'index.md', '- name: Sam\n');
  await prov.addBot(userId, bot);
  await prov.addBot(userId, sibling);
  say('kernel, sandbox tools, disk owners:');
  await sh(['sh', '-c', `uname -r; bwrap --version; socat -V | head -2; claude --version; id; ls -ldn ${GUEST.home} ${GUEST.user} ${GUEST.bots}/*`]);
  const ro = await sh(['touch', `${GUEST.user}/profile/should-fail`]);
  if (ro.exitCode === 0) throw new Error('the profile disk is writable inside the sandbox');

  say('policy test on the production mounts:');
  const r = await sh(['node', '--test', '--test-name-pattern', 'scripted tool calls', 'runtime-cc/test/binary.test.js'], {
    cwd: '/opt/archie',
    timeoutSeconds: 600,
    env: {
      HOME: '/tmp', ARCHIE_CC_BINARY: '1', ARCHIE_CC_REQUIRE_BASH: '1', ARCHIE_CC_REPORT: '1',
      ARCHIE_CC_GATE: JSON.stringify({
        botDir: names.botPath(bot), siblingDir: names.botPath(sibling), userDir: GUEST.user, homeDir: GUEST.home,
        nonce, evidence: EVIDENCE, channelDir: `${CHANNEL_ROOT}/${bot}`, channelEvidence: CHANNEL_EVIDENCE,
      }),
    },
  });
  const { stdout: evidence } = await sh(['cat', EVIDENCE], { quiet: true });
  const verdict = gateVerdict({ exitCode: r.exitCode, evidence, nonce });
  for (const w of verdict.why) say(`  not passed: ${w}`);
  const { stdout: channelEvidence } = await sh(['cat', CHANNEL_EVIDENCE], { quiet: true });
  const channel = channelVerdict({ evidence: channelEvidence, nonce });
  for (const w of channel.why) say(`  not passed: ${w}`);

  say('a tool with a run\'s grant (made-up, at a stand-in in the sandbox):');
  const t = await sh(['/opt/archie/bin/check-tools', nonce], { user: 'root', cwd: '/', timeoutSeconds: 120 });
  const tools = toolsVerdict({ exitCode: t.exitCode, evidence: t.stdout, nonce });
  for (const w of tools.why) say(`  not passed: ${w}`);

  say('that tool and its grant after a pause and a resume:');
  const root = { user: 'root', cwd: '/', timeoutSeconds: 60 };
  // The command stays a second: what it starts is ended with it if it hasn't its own session yet (gate run 2e3bfe91e9d03368).
  // Then a command of its own sees it running: if it isn't, not finding it later shows nothing.
  const leave = async (grant) => {
    await sh(['sh', '-c', 'MCPFS_BEARER_TOKEN="$1" setsid sleep 900 </dev/null >/dev/null 2>&1 & sleep 1', 'sh', grant], root);
    const { stdout } = await sh(['sh', '-c', HOLDING, 'sh', grant], { ...root, quiet: true });
    if (stdout !== '1') throw new Error('the program left on purpose was not seen running before the pause');
  };
  const pause = async () => {
    const status = await prov.pauseUser(userId);
    if (status !== 'paused') throw new Error(`the sandbox is ${status}, not paused`);
  };
  await leave(nonce);
  await pause();
  await prov.resumeUser(userId);
  const p = await sh(['sh', '-c', AFTER_PAUSE, 'sh', nonce], root);
  const paused = pauseVerdict({ exitCode: p.exitCode, evidence: p.stdout });
  for (const w of paused.why) say(`  not passed: ${w}`);

  say('the clean-up before the relay, on a paused sandbox with an old tool in it:');
  const { sandboxId } = await store.getUser(userId);
  const clean = createProvisioner({ api, store, imageId, names, labels: { gate: nonce }, tools: {
    clearing: true, pending: async () => false, settled: async () => {}, forSandbox: async () => ({ relay: true, any: true, rules: [], bots: {}, failed: {}, gone: [], taken: [] }) } });
  let cleaned = true;
  const not = (w) => { cleaned = false; say(`  not passed: ${w}`); }; // said at once: the clean-up itself may throw
  if (!opensOnly(DEFAULT_NETWORK, await api.getNetwork(sandboxId))) not("the rules without an old tool were not recognized as ours, so refusing them with one shows nothing");
  await api.updateNetwork(sandboxId, withOldTool(DEFAULT_NETWORK, nonce));
  const old = await api.getNetwork(sandboxId);
  if (!hasOldTool(old) || opensOnly(DEFAULT_NETWORK, old)) not("the old tool's rule was not seen before, so not seeing it after shows nothing");
  const grant = randomUUID(); // another one than before the first pause, so that this is the program looked for
  await leave(grant);
  await pause();
  await clean.clearTools(userId);
  await prov.resumeUser(userId);
  if (!opensOnly(DEFAULT_NETWORK, await api.getNetwork(sandboxId))) not("after the clean-up: the old tool's rule was not shown to be gone");
  const c = await sh(['sh', '-c', AFTER_PAUSE, 'sh', grant], root);
  pauseVerdict({ exitCode: c.exitCode, evidence: c.stdout, cold: true }).why.forEach(not);
  passed = verdict.passed && channel.passed && tools.passed && paused.passed && cleaned;
} catch (err) {
  say(`GATE ERROR: ${err.message}`);
} finally {
  if (prov) {
    const { sandboxId } = await store.getUser(userId);
    try {
      await stopRehearsalSandbox(api, sandboxId, names.sandbox(userId));
    } catch (err) {
      passed = false;
      say(`Could not confirm the rehearsal sandbox was stopped: ${err.message}`);
    }
  }
  // Last, and whatever the results above say.
  const mounts = api.mountProblem();
  if (mounts) { passed = false; say(`  not passed: ${mounts}`); }
  say(passed ? 'GATE PASSED' : 'GATE FAILED');
  if (values.out) await writeFile(values.out, log.join('\n') + '\n');
}
process.exitCode = passed ? 0 : 1;
