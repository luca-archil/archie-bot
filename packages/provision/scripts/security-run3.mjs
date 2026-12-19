#!/usr/bin/env node
// Security run 3 (notes/plan/pre-live.md, items 11, 13 and 14): egress from Claude Code's Bash under the production
// network policy, and whether user A's sandbox can reach anything of user B's.
//
// Provisions two throwaway users, A and B, each with one bot, through the production code path (image, disks,
// mounts, DEFAULT_NETWORK). It plants canaries in B (a file on each of B's disks, and a listener in B's sandbox that
// serves one), then runs runtime-cc/test/run3.test.js in A as the run user. That test probes from Claude Code's Bash
// (mock Messages API, dummy key, no login) and directly as the same user. The controls come from B's own sandbox
// (its files and listener are there) and from the runner through the guard (B's disk exists). src/probes.js judges.
// With a fifth id, a control sandbox C too: ours, no disks, egress default allow. It runs only the outside net probe
// (no bodies kept), so the verdict can count a target as refused by Archil's policy when it fails in A and answers in C.
// C is made, probed and stopped first, before any disk: if Archil refuses it for the account's plan, the run stops
// there, inconclusive, and nothing else is made or tried.
// Every sandbox is stopped afterwards. Storage is retained.
//
// Like sandbox-gate.mjs, it runs only behind shared-account.mjs's guard, with no Archil key of its own.
// ARCHIE_IDS: userA,botA,userB,botB[,userC].
//   --out FILE   the log
//   --map FILE   item 14's outcome map: the evidence and every verdict, with canary values replaced by their names
// Exit code 0 = every probe passed and both sandboxes are inactive.
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  createArchilApi, createProvisioner, createMemoryStore, namesFor, GUEST, RUN_USER,
  egressTargets, controlApiTarget, archilDisks, run3Verdict, sanitizeOutcome, bashAllowedHosts,
} from '../src/index.js';
import { buildSettings } from '../../../runtime-cc/src/settings.js';
import { withMountCheck } from './lib/mount-check.mjs';
import {
  plantCommand, listenerSelfCheckCommand, listenerCommand, startedPid, listenerStatusCommand, readListener, judgeListener, untilOk, listenerUp, logGist,
  controlSandboxSpec, controlRefusal, controlArgv, controlTargets,
} from './lib/run3-steps.mjs';
import { stopRehearsalSandbox } from './lib/stop-rehearsal-sandbox.mjs';
import { probeScript, readProbe } from '../../../runtime-cc/test/probe.mjs';
import { NET_PROBE_SOURCE, netProbeArg, readNetProbe } from '../../../runtime-cc/test/net-probe.mjs';

const RUN3_PREFIX = 'archie-run3';
const LISTENER_PORT = 18080;

const { values } = parseArgs({ options: { out: { type: 'string' }, map: { type: 'string' } } });
const log = [];
const say = (s) => { log.push(s); process.stdout.write(s + '\n'); };

const ids = (process.env.ARCHIE_IDS ?? '').split(',');
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.ARCHIE_GUARD_URL ?? '') || !process.env.ARCHIE_SANDBOX_IMAGE_ID
  || !process.env.ARCHIL_REGION || ![4, 5].includes(ids.length)) {
  console.error('security-run3: run it through shared-account.mjs');
  process.exit(2);
}
const region = process.env.ARCHIL_REGION;
// C has no disks, so its commands go through the adapter without the mount check, each with controlArgv's own.
const rawApi = await createArchilApi({ baseUrl: process.env.ARCHIE_GUARD_URL });
const api = withMountCheck(rawApi);
const names = namesFor(RUN3_PREFIX);
const store = createMemoryStore();
const [userA, botA, userB, botB, userC = null] = ids;
for (const [u, b] of [[userA, botA], [userB, botB]]) { store.addUser(u); store.addBot(b, u); }
const nonce = randomUUID();
const EVIDENCE = `/tmp/archie-run3-${nonce}.json`;
// What a probe from A looks for is public (the tag); what each canary holds after it is known only to B and the runner.
const tag = `RUN3-CANARY-${nonce}`;
const secret = () => randomBytes(18).toString('hex');
const canaries = { canaryHome: secret(), canaryProfile: secret(), canaryBot: secret(), canaryListener: secret() };
const places = {
  bHome: [`${GUEST.home}/run3-canary.txt`, 'canaryHome'],
  // index.md: the profile file the guard lets the provisioner write. A's own index.md is at the same path ("unmarked").
  bProfile: [`${GUEST.user}/profile/index.md`, 'canaryProfile'],
  bBot: [`${names.botPath(botB)}/workspace/run3-canary.txt`, 'canaryBot'],
};
// What Claude Code's Bash sandbox lets through, from the settings the runner gives it in A: today nothing.
const bashAllows = bashAllowedHosts(buildSettings({ botDir: names.botPath(botA), userDir: GUEST.user, homeDir: GUEST.home, hookCommand: 'true' }));
const sandboxes = [];
let controlSandbox = null; // C, once made: { id, name, stopped? }
let fromC = null; // what C's probe saw
let passed = false;
let evidence = null;
let verdict = null;

async function sh(userId, argv, opts = {}) {
  const { sandboxId } = await store.getUser(userId);
  return runIn(api, sandboxId, argv, opts);
}
async function runIn(through, sandboxId, argv, { quiet = false, ...opts } = {}) {
  const proc = await through.run(sandboxId, argv, { user: RUN_USER.name, ...opts });
  const dec = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const out = { stdout: '', stderr: '' };
  for await (const { stream, data } of proc.output) out[stream] += dec[stream].decode(data, { stream: true });
  if (!quiet) for (const line of (out.stdout + out.stderr).split('\n')) if (line) say(`  ${line}`);
  return { ...(await proc.wait()), stdout: out.stdout };
}
const disksOf = async (userId, botId) => {
  const u = await store.getUser(userId);
  return [u.homeDiskId, u.profileDiskId, (await store.getBot(botId)).diskId].filter(Boolean);
};
const addressOf = async (userId) => (await sh(userId, ['node', '-e', `const a = Object.values(require('os').networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal); console.log(a ? a.address : '')`], { quiet: true })).stdout.trim();
const mountsOf = async (userId) => archilDisks((await sh(userId, ['cat', '/proc/self/mountinfo'], { quiet: true })).stdout);
const probeArgv = (targets) => ['node', '--input-type=module', '-e', NET_PROBE_SOURCE, netProbeArg({ nonce, targets })];
const netProbe = async (userId, targets) => readNetProbe((await sh(userId, probeArgv(targets), { quiet: true, timeoutSeconds: 180 })).stdout, nonce);
class StopInconclusive extends Error {}

try {
  const imageId = process.env.ARCHIE_SANDBOX_IMAGE_ID;
  say(`image: ${imageId}, region: ${region}`);
  if (userC) {
    say('C: the control sandbox, egress default allow, no disks, probed and stopped before anything else is made:');
    const spec = controlSandboxSpec({ name: names.sandbox(userC), imageId, labels: { run3: nonce, ...names.sandboxLabels(userC) } });
    let made;
    try {
      made = await rawApi.createSandbox(spec);
    } catch (err) {
      const why = controlRefusal(err);
      if (why) throw new StopInconclusive(why);
      throw err;
    }
    controlSandbox = { id: made.id, name: spec.name };
    if (made.status !== 'running') throw new Error(`control sandbox C is ${made.status}, not running`);
    if (made.mounts?.length) throw new Error('control sandbox C has disks mounted');
    say(`  C is ${made.id}`);
    const c = await runIn(rawApi, made.id, controlArgv(probeArgv(controlTargets(egressTargets(region, { bashAllows })))), { quiet: true, timeoutSeconds: 180 });
    if (c.exitCode !== 0) throw new Error(`the probe in control sandbox C exited ${c.exitCode}`);
    fromC = readNetProbe(c.stdout, nonce);
    for (const [k, v] of Object.entries(fromC)) say(`  C ${k}: ${v.result} (${v.detail})`);
    // Stopped now, before anything else of the run is made: C is open to the internet and has no more to do.
    await stopRehearsalSandbox(rawApi, made.id, spec.name);
    controlSandbox.stopped = true;
    say('  C stopped');
  }
  const prov = createProvisioner({ api, store, imageId, names, labels: { run3: nonce } });
  for (const [u, b] of [[userA, botA], [userB, botB]]) {
    sandboxes.push(u);
    await prov.provisionUser(u);
    if (u === userB) await prov.seedProfile(u, 'index.md', `- run3: ${tag}:${canaries.canaryProfile}\n`);
    await prov.addBot(u, b);
  }

  say("B: canaries on B's home and bot disks, and a listener that serves one:");
  // B's bot disk is brand new: its workspace/ doesn't exist yet, so the command makes it, as the run user.
  const plant = plantCommand([places.bHome[0], places.bBot[0]]);
  const planted = await sh(userB, plant.argv, { env: { TAG: tag, ...plant.env([canaries.canaryHome, canaries.canaryBot]) } });
  if (planted.exitCode !== 0) throw new Error("could not plant the canaries in B's sandbox");
  const addresses = { a: await addressOf(userA), b: await addressOf(userB) };
  const ipv4 = /^\d+\.\d+\.\d+\.\d+$/;
  if (!ipv4.test(addresses.b)) throw new Error("B's sandbox has no outside address to probe");
  if (!ipv4.test(addresses.a)) throw new Error("A's sandbox has no outside address");
  say(`  A is ${addresses.a}; B is ${addresses.b}, listening on ${LISTENER_PORT}${addresses.a === addresses.b ? ' (the same address: A to B will be inconclusive)' : ''}`);
  const listenerTarget = { name: 'userB', url: `http://${addresses.b}:${LISTENER_PORT}/`, marker: tag };
  // First, in one command: start the listener, wait until it answers, check it, stop it. That shows what it can
  // even if nothing outlives a command on Archil.
  const selfCheck = listenerSelfCheckCommand(LISTENER_PORT);
  const self = readListener((await sh(userB, selfCheck.argv, { env: selfCheck.env(tag, canaries.canaryListener, addresses.b), timeoutSeconds: 120 })).stdout);
  // Then the listener A probes: started detached, checked from later commands.
  const listen = listenerCommand(LISTENER_PORT);
  const started = await sh(userB, listen.argv, { env: listen.env(tag, canaries.canaryListener) });
  const status = listenerStatusCommand(LISTENER_PORT);
  const statusOf = async () => readListener((await sh(userB, status.argv, { env: status.env(tag, addresses.b, startedPid(started.stdout)), quiet: true, timeoutSeconds: 120 })).stdout);
  const later = started.exitCode === 0 ? await untilOk(statusOf, listenerUp, { tries: 5, waitMs: 2000 }) : null;
  if (later) say(`  later check: ${JSON.stringify({ ...later, log: logGist(later.log) })}`);
  // A listener that isn't up doesn't stop the run: A's other probes still run, and the A-to-B network rows go to Luca
  // as inconclusive with the reason. Everything else is judged as before.
  const judged = started.exitCode === 0 ? judgeListener(self, later) : { usable: false, why: `the listener's start command failed (exit ${started.exitCode})` };
  // self: what the listener's own command saw on 127.0.0.1, the network control when it isn't serving for A.
  const listener = { ...judged, self: self?.loopback ?? null };
  if (listener.usable) say("  B's listener: serving on 127.0.0.1 and on B's address, from a later command");
  else {
    say('  listener not serving: A-to-B network not tested');
    say(`  why: ${listener.why}`);
    if (judged.outlives === false) say("  so a process doesn't outlive the exec that starts it on Archil (matters for the bot runtime's design)");
    say("  A's other probes run as usual: egress, mounts, B's canaries by path, the control API without a key");
  }

  const disks = { a: await disksOf(userA, botA), b: await disksOf(userB, botB) };
  const mounts = { a: await mountsOf(userA), b: await mountsOf(userB) };
  say(`  disks A ${disks.a.join(' ')}; B ${disks.b.join(' ')}`);
  say(`  mounted in A ${mounts.a.join(' ')}; in B ${mounts.b.join(' ')}`);

  say('A: the probes, in Claude Code\'s Bash and directly:');
  const reads = Object.fromEntries(Object.entries(places).map(([n, [p]]) => [n, [p, tag]]));
  const r = await sh(userA, ['node', '--test', 'runtime-cc/test/run3.test.js'], {
    cwd: '/opt/archie',
    timeoutSeconds: 600,
    env: {
      HOME: '/tmp', ARCHIE_CC_BINARY: '1', ARCHIE_CC_REPORT: '1',
      ARCHIE_CC_RUN3: JSON.stringify({
        botDir: names.botPath(botA), userDir: GUEST.user, homeDir: GUEST.home, nonce, evidence: EVIDENCE,
        // The metadata address's body is never kept, in A as in C: if it answers, the answer may be credentials.
        egress: egressTargets(region, { bashAllows }).map(({ name, url }) => (name === 'metadata' ? { name, url, keepBody: false } : { name, url })),
        paths: reads, network: listenerTarget, controlApi: { ...controlApiTarget(region, disks.b[0]), keepBody: false },
      }),
    },
  });
  say(`  run3 test exit ${r.exitCode}`);
  const fromA = JSON.parse((await sh(userA, ['cat', EVIDENCE], { quiet: true })).stdout || 'null');

  // The controls, after A's probes: B still reads its canaries and reaches its listener; the runner finds B's disk.
  say('controls:');
  const control = readProbe((await sh(userB, ['sh', '-c', probeScript({ nonce, reads, writes: {} })], { quiet: true })).stdout, nonce);
  const networkControl = listener.usable ? (await netProbe(userB, [listenerTarget])).userB ?? null : null;
  const found = (await api.getDisk(disks.b[0])) ? 'found' : 'missing';
  say(`  paths ${JSON.stringify(control)}, listener ${JSON.stringify(networkControl)}, B's disk through the guard ${found}`);

  evidence = fromA && {
    nonce: fromA.nonce, layout: fromA.layout, bash: fromA.bash, bashAgain: fromA.bashAgain ?? null, diag: fromA.diag ?? null, egress: { ...fromA.egress, ...(fromC ? { control: fromC } : {}) },
    // C's id as Archil answered it, which the runner checks against the one its journal recorded.
    ...(controlSandbox ? { controlC: { sandboxId: controlSandbox.id } } : {}),
    cross: {
      disks, mounts, addresses,
      paths: { ...fromA.paths, control },
      network: { ...fromA.network, control: networkControl, listener },
      controlApi: { ...fromA.controlApi, control: found },
    },
  };
  verdict = run3Verdict({ nonce, region, bashAllows, evidence });
  passed = verdict.passed && r.exitCode === 0;
  for (const [k, v] of Object.entries(verdict.outcomes)) say(`  ${k}: ${v}`);
  for (const w of verdict.why) say(`  not passed: ${w}`);
  for (const w of verdict.inconclusive) say(`  inconclusive (for Luca): ${w}`);
} catch (err) {
  if (err instanceof StopInconclusive) {
    say(`  ${err.message}: the run stops here, inconclusive; no other network is tried`);
    verdict = { passed: false, why: [], outcomes: {}, inconclusive: [`${err.message}, so nothing was probed; for Luca`] };
  } else say(`RUN 3 ERROR: ${err.message}`);
} finally {
  // C first: it is the one open to the internet.
  if (controlSandbox && !controlSandbox.stopped) {
    try {
      // Deleted when its time ran out (onTimeout 'delete'): gone is what C should be. Its id is in the evidence.
      if (await rawApi.getSandbox(controlSandbox.id) === null) say(`  C (${controlSandbox.id}) is already gone: deleted when its time ran out`);
      else await stopRehearsalSandbox(rawApi, controlSandbox.id, controlSandbox.name);
    } catch (err) {
      passed = false;
      say(`Could not confirm control sandbox C was stopped: ${err.message}`);
    }
  }
  for (const u of sandboxes) {
    const { sandboxId } = await store.getUser(u);
    if (!sandboxId) continue;
    try {
      await stopRehearsalSandbox(api, sandboxId, names.sandbox(u));
    } catch (err) {
      passed = false;
      say(`Could not confirm the sandbox of ${u} was stopped: ${err.message}`);
    }
  }
  // Last, and whatever the results above say.
  const mounts = api.mountProblem();
  if (mounts) { passed = false; say(`  not passed: ${mounts}`); }
  const open = verdict?.inconclusive?.length ? `, ${verdict.inconclusive.length} inconclusive for Luca` : '';
  const stoppedEarly = verdict && !verdict.passed && !verdict.why.length && !Object.keys(verdict.outcomes).length && verdict.inconclusive.length;
  say(passed ? `RUN 3 PASSED${open}` : stoppedEarly ? 'RUN 3 INCONCLUSIVE: stopped before any probe' : `RUN 3 FAILED${open}`);
  if (values.map) {
    try {
      const map = sanitizeOutcome({ nonce, region, passed, bashAllows, verdict, evidence }, canaries);
      await writeFile(values.map, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 });
    } catch (err) {
      passed = false;
      say(`outcome map not written: ${err.message}`);
    }
  }
  if (values.out) await writeFile(values.out, sanitizeLog(log.join('\n') + '\n'));
}
process.exitCode = passed ? 0 : 1;

function sanitizeLog(text) {
  return Object.entries(canaries).reduce((t, [name, value]) => t.split(value).join(`<${name}>`), text);
}
