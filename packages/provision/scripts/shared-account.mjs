#!/usr/bin/env node
// Runs step 4's gate, then the repro, on an Archil account that holds other people's resources. Everything goes
// through lib/archil-guard.mjs, which can only create the plan's names and only touch what this run created.
//
//   shared-account.mjs inventory --plan FILE                                             read-only
//   shared-account.mjs run       --plan FILE --plan-sha256 HEX --commit SHA
//   shared-account.mjs cleanup   --plan FILE --plan-sha256 HEX --commit SHA --journal-sha256 HEX
//
// A plan is used once: its run folder is run-<runId> next to the plan file, and `run` refuses if it exists. It gets
// inventory-before/after.json, journal.jsonl (every id, saved as it is created), gate.txt, repro.json and
// summary.json. The journal's first line ties it to this plan, commit, region, folder and inventory; `cleanup`
// stops its recorded sandboxes and reports retained resources once those bindings and the journal hash match.
// Plan: { runId, region, gate: [user, bot, bot], repro: [user, bot, bot] }.
// Or, for security run 3: { runId, region, run3: [userA, botA, userB, botB] }: 6 disks, 2 sandboxes, and one image
// built from the reviewed commit, for this run only. A fifth id, userC, adds control sandbox C: no disks, the only
// sandbox whose network may be open (egress allowed, no lists), used for the network probe alone. If Archil refuses
// it because the account's plan doesn't allow that network, nothing else is tried and C's rows may be inconclusive. Each disk may be mounted only in its own user's sandbox. One
// profile write may be sent, B's index.md seed: one attempt, no retry. It runs security-run3.mjs (run3.txt,
// run3-map.json) and passes only on positive evidence: the map says passed, everything planned was created and
// nothing else, one seed went out, and the guard refused nothing. Storage is retained, as in every run.
// Or, to practise shared folders: { runId, region, shared: [user, bot, bot, bot] }: 6 disks (the user's, one of them for shared
// folders, and the bots'), 1 sandbox and one image. No profile is written. It runs shared-folders-run.mjs (shared.json).
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createArchilApi, buildSandboxImage, namesFor, GUEST, PRIVATE_NAMES, ARCHIL_ISOLATION } from '../src/index.js';
import { causeOf, inventory, openJournal, startGuard } from './lib/archil-guard.mjs';
import { sandboxIsInactive, stopRehearsalSandbox } from './lib/stop-rehearsal-sandbox.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const TARGETS = { 'aws-us-west-2': 'https://control.green.us-west-2.aws.prod.archil.com' };

/** The exact names a plan may create. */
export function planNames(plan) {
  const of = (prefix, [user, ...bots]) => {
    const n = namesFor(prefix);
    // As the provisioner mounts them (mountsFor): home, the profile read-only, each bot at its own path.
    const mounts = { [n.homeDisk(user)]: { path: GUEST.home, readOnly: false }, [n.profileDisk(user)]: { path: GUEST.user, readOnly: true },
      ...Object.fromEntries(bots.map((b) => [n.botDisk(b), { path: n.botPath(b), readOnly: false }])) };
    return { profile: n.profileDisk(user), disks: Object.keys(mounts), sandboxes: [n.sandbox(user)], mounts: { [n.sandbox(user)]: mounts } };
  };
  if (!/^[0-9a-f]{16}$/.test(plan.runId)) throw new Error('plan: bad runId');
  if ('shared' in plan) {
    if ('gate' in plan || 'repro' in plan || 'run3' in plan) throw new Error('plan: shared takes no other run');
    if (!Array.isArray(plan.shared) || plan.shared.length !== 4) throw new Error('plan: shared needs [user, bot, bot, bot]');
    const n = namesFor('archie-share');
    const { sandboxes, mounts } = of('archie-share', plan.shared);
    const disks = { ...mounts[sandboxes[0]], [n.sharedDisk(plan.shared[0])]: { path: GUEST.shared, readOnly: false } };
    if (Object.keys(disks).length !== 6) throw new Error('plan: names are not distinct');
    return { runId: plan.runId, shared: true, disks: Object.keys(disks), profileDisks: [], sandboxes, mounts: { [sandboxes[0]]: disks } };
  }
  if ('run3' in plan) {
    if ('gate' in plan || 'repro' in plan) throw new Error('plan: run3 takes no gate or repro');
    if (!Array.isArray(plan.run3) || ![4, 5].includes(plan.run3.length)) throw new Error('plan: run3 needs [userA, botA, userB, botB] or [userA, botA, userB, botB, userC]');
    const [userA, botA, userB, botB, userC] = plan.run3;
    const [a, b] = [of('archie-run3', [userA, botA]), of('archie-run3', [userB, botB])];
    // Only B's profile is written (its index.md seed); A's is never touched from outside.
    const names = { runId: plan.runId, run3: true, disks: [...a.disks, ...b.disks], profileDisks: [b.profile], sandboxes: [...a.sandboxes, ...b.sandboxes],
      mounts: { ...a.mounts, ...b.mounts } };
    if (userC !== undefined) {
      // Control sandbox C: no disk may go into it (its mounts are empty), and only it may have the open network.
      const c = namesFor('archie-run3').sandbox(userC);
      Object.assign(names, { sandboxes: [...names.sandboxes, c], controlSandbox: c, mounts: { ...names.mounts, [c]: {} } });
    }
    if (new Set([...names.disks, ...names.sandboxes]).size !== 6 + names.sandboxes.length) throw new Error('plan: names are not distinct');
    return names;
  }
  if (!Array.isArray(plan.gate) || !Array.isArray(plan.repro)) throw new Error('plan: gate and repro need [user, bot, bot]');
  if (plan.gate.length !== 3 || plan.repro.length !== 3) throw new Error('plan: gate and repro need [user, bot, bot]');
  const [g, r] = [of('archie-gate', plan.gate), of('archie-test', plan.repro)];
  // Runs 1 and 2 have one user at a time, so their disks aren't bound to a sandbox (run 3's are: two users at once).
  const names = { runId: plan.runId, disks: [...g.disks, ...r.disks], profileDisks: [g.profile, r.profile], sandboxes: [...g.sandboxes, ...r.sandboxes] };
  if (new Set([...names.disks, ...names.sandboxes]).size !== 10) throw new Error('plan: names are not distinct');
  return names;
}

/** Take the plan's run folder. Atomic: of two runs at once, or a second run of a plan, only one gets it. */
export function claimRun(planFile, plan) {
  const dir = path.join(path.dirname(realpathSync(planFile)), `run-${plan.runId}`);
  try { mkdirSync(dir, { mode: 0o700 }); } catch (err) {
    throw new Error(err.code === 'EEXIST' ? `${dir} exists: this plan was already used; make a new plan` : err.message, { cause: err });
  }
  return dir;
}

/** @param {{ planSha256: string, commit: string, region: string, runId: string }} binding */
export function startJournal(dir, binding, before) {
  const text = JSON.stringify(before, null, 2) + '\n';
  writeFileSync(path.join(dir, 'inventory-before.json'), text, { mode: 0o600, flag: 'wx' });
  const journal = openJournal(path.join(dir, 'journal.jsonl'), { fresh: true });
  journal.add({ op: 'run', ...binding, dir: realpathSync(dir), inventorySha256: sha256(text) });
  return journal;
}

/** Reopen a run's journal and inventory for cleanup. Throws unless both belong to exactly this run. */
export function loadRun(dir, binding, names, journalSha256) {
  const no = (why) => { throw new Error(`not this run's records: ${why}; nothing changed`); };
  const journalText = readFileSync(path.join(dir, 'journal.jsonl'));
  if (sha256(journalText) !== journalSha256) no('the journal is not the reviewed one');
  const beforeText = readFileSync(path.join(dir, 'inventory-before.json'));
  const entries = journalText.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const [head, ...rest] = entries;
  if (head?.op !== 'run' || rest.some((e) => e.op === 'run')) no('the journal has no single run header');
  for (const k of ['planSha256', 'commit', 'region', 'runId']) if (!binding[k] || head[k] !== binding[k]) no(`${k} is ${head[k]}, expected ${binding[k]}`);
  if (head.dir !== realpathSync(dir)) no(`it was written in ${head.dir}`);
  if (head.inventorySha256 !== sha256(beforeText)) no('the inventory is not the one taken before this run');
  const before = JSON.parse(beforeText);
  const old = new Set([...before.disks, ...before.sandboxes].map((x) => x.id));
  const seen = new Set();
  for (const [i, e] of rest.entries()) {
    if (e.op !== 'created' || e.kind === 'image') continue;
    const planned = { disk: names.disks, sandbox: names.sandboxes }[e.kind];
    if (!planned?.includes(e.name)) no(`${e.kind} ${e.id} (${e.name}) is not in the plan`);
    if (!rest.slice(0, i).some((x) => x.op === 'intent' && x.kind === e.kind && x.name === e.name)) no(`${e.kind} ${e.id} has no create request`);
    if (old.has(e.id)) no(`${e.kind} ${e.id} existed before the run`);
    if (seen.has(e.id) || seen.has(e.name)) no(`${e.kind} ${e.id} (${e.name}) is listed twice`);
    seen.add(e.id).add(e.name);
  }
  return { before, journal: openJournal(path.join(dir, 'journal.jsonl')) };
}

/** Archil can't name the account behind a key. Ids are unique, so most of the earlier disks must still be there. */
export function sameAccount(before, now) {
  const ids = new Set(now.disks.map((d) => d.id));
  const kept = before.disks.filter((d) => ids.has(d.id)).length;
  return before.disks.length > 0 && kept * 2 > before.disks.length;
}

/** Stop this run's recorded sandboxes and report the retained resources. */
export async function cleanupRun({ dir, binding, names, journalSha256, target, apiKey, say }) {
  const { before, journal } = loadRun(dir, binding, names, journalSha256);
  if (!sameAccount(before, await inventory({ target, apiKey }))) throw new Error('this key opens a different account than the run used; nothing changed');
  const guard = await startGuard({ target, apiKey, journal, plan: names, before, cleanupOnly: true });
  try {
    const api = await createArchilApi({ apiKey: 'guarded', region: binding.region, baseUrl: guard.url });
    const open = journal.open();
    for (const e of open) { // check everything before the first change
      const x = await (e.kind === 'sandbox' ? api.getSandbox(e.id) : api.getDisk(e.id));
      if (x && x.name !== e.name) throw new Error(`${e.kind} ${e.id} is named ${x.name}, expected ${e.name}; nothing changed`);
    }
    for (const e of open.filter((x) => x.kind === 'sandbox')) {
      if (goneAsAsked(await api.getSandbox(e.id), e, names)) { say(`sandbox ${e.id}: control C, already gone (deleted when its time ran out)`); continue; }
      await stopRehearsalSandbox(api, e.id, e.name);
      say(`sandbox ${e.id}: inactive`);
    }
    for (const { kind, id } of [...open.filter((x) => x.kind === 'disk'), ...journal.entries.filter((x) => x.kind === 'image' && x.op === 'created')]) {
      say(`${kind} ${id}: recorded, left untouched`);
    }
  } finally { await guard.close(); }
  const after = await inventory({ target, apiKey });
  const diff = compare(before, after, journal);
  say(`ours left: ${JSON.stringify(diff.oursLeft)}`);
  const unresolved = unresolvedCreates(journal);
  if (unresolved.length) say(`unresolved creates left untouched: ${JSON.stringify(unresolved)}`);
  const unverified = unverifiedSandboxes(after, journal, names);
  if (unverified.length) say(`sandbox state unresolved: ${JSON.stringify(unverified)}`);
  return { before, journal, code: unverified.length || unresolved.some(({ kind }) => kind === 'sandbox') ? 1 : 0 };
}

/** What changed between two inventories, split into ours (in the journal) and others'. */
export function compare(before, after, journal) {
  const out = { oursLeft: [], othersGone: [], othersNew: [], othersStatusChanged: [] };
  for (const [kind, key] of [['disk', 'disks'], ['sandbox', 'sandboxes']]) {
    const [b, a] = [new Map(before[key].map((x) => [x.id, x])), new Map(after[key].map((x) => [x.id, x]))];
    for (const x of after[key]) {
      if (journal.has(kind, x.id)) out.oursLeft.push({ kind, ...x });
      else if (!b.has(x.id)) out.othersNew.push({ kind, ...x });
      else if (b.get(x.id).status !== x.status) out.othersStatusChanged.push({ id: x.id, name: x.name, from: b.get(x.id).status, to: x.status });
    }
    for (const x of before[key]) if (!a.has(x.id)) out.othersGone.push({ kind, ...x });
  }
  return out;
}

function unresolvedCreates(journal) {
  return [
    ...journal.pending().map(({ kind, name }) => ({ kind, name, outcome: 'pending' })),
    ...journal.entries.filter(({ op }) => op === 'unclear').map(({ kind, name }) => ({ kind, name, outcome: 'unclear' })),
  ];
}

/** Control sandbox C asks Archil for onTimeout 'delete': gone once its time is up is how it should end. Only C. */
const goneAsAsked = (sandbox, entry, names) => sandbox == null && !!names?.controlSandbox && entry.name === names.controlSandbox;

function unverifiedSandboxes(inventory, journal, names) {
  const current = new Map(inventory.sandboxes.map((sandbox) => [sandbox.id, sandbox]));
  return journal.open().filter(({ kind }) => kind === 'sandbox').flatMap((entry) => {
    const sandbox = current.get(entry.id);
    if (goneAsAsked(sandbox, entry, names)) return [];
    return sandboxIsInactive(sandbox, entry) ? [] : [{ id: entry.id, name: entry.name, status: sandbox?.status ?? 'unverified' }];
  });
}

/** The reviewed commit's files in a new folder, so nothing untracked or ignored can get into the image. */
function committedTree(git, commit) {
  const dir = mkdtempSync(path.join(tmpdir(), 'archie-tree-'));
  const tar = git(['archive', '--format=tar', commit], null);
  const r = spawnSync('tar', ['-x', '-C', dir], { input: tar });
  if (r.status !== 0) throw new Error('could not unpack the reviewed commit');
  return dir;
}

/** What run 3 must show besides its own exit code. Each entry is a reason it did not pass; none means it did. */
export function run3Evidence({ file, journal, guard, names }) {
  // C is made first. If Archil refused it for the account's plan, the run stopped there: that is inconclusive, never a
  // pass, and is the one case where nothing of A or B is expected. Anything else made, or any other stop, is a fault.
  if (controlRefused(journal, names)) {
    const made = journal.entries.filter((e) => e.op === 'created' && e.kind !== 'image');
    const halt = guard.halted();
    const clean = !made.length && !unresolvedCreates(journal).length && !guard.refused.length
      && halt?.level === 'refused' && halt.why === `sandbox ${names.controlSandbox}: ${C_REFUSED}`;
    return [clean ? `inconclusive: Archil refused control C for the account's plan (${C_REFUSED}); nothing else was made`
      : `control C was refused for the account's plan, but the run did not stop cleanly there`];
  }
  const why = [];
  let text = null;
  try { text = readFileSync(file('run3-map.json'), 'utf8'); } catch { why.push('no outcome map'); }
  if (text !== null) {
    let map;
    try { map = JSON.parse(text); } catch { map = undefined; }
    why.push(...run3MapFaults(map, { journal, names }));
  }
  why.push(...madeAsPlanned({ journal, guard, names }));
  const seeds = journal.entries.filter((e) => e.op === 'call' && e.method === 'POST' && /\/exec$/.test(e.path));
  if (seeds.length !== 1 || seeds[0].status >= 300) why.push("B's seed was not sent exactly once and accepted");
  return why;
}
/** Why what was made isn't exactly what the plan names, by a run the guard had nothing against. */
function madeAsPlanned({ journal, guard, names }) {
  const why = [];
  const created = (kind) => journal.entries.filter((e) => e.op === 'created' && e.kind === kind).map((e) => e.name).sort();
  if (JSON.stringify(created('disk')) !== JSON.stringify([...names.disks].sort())) why.push(`the disks created are not exactly the planned ${names.disks.length}`);
  if (JSON.stringify(created('sandbox')) !== JSON.stringify([...names.sandboxes].sort())) why.push(`the sandboxes created are not exactly the planned ${names.sandboxes.length}`);
  if (created('image').length !== 1) why.push('not exactly one image');
  if (unresolvedCreates(journal).length) why.push('a create has no clear outcome');
  if (guard.halted()) why.push('the guard stopped the run');
  if (guard.refused.length) why.push('the guard refused a request');
  return why;
}
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** The probes whose outcome run 3 needs; each must be "pass". A to B over the network is Archil's isolation, cited. */
export const RUN3_OUTCOMES = [
  'mounts A has none of B', 'mounts A only its own', 'mounts control B sees its own', 'network A to B', 'control API control B disk found',
  'control API inside B disk without a key', 'control API outside B disk without a key',
  ...['bHome', 'bProfile', 'bBot'].flatMap((p) => ['control', 'inside', 'outside'].map((l) => `path ${l} ${p}`)),
  ...PRIVATE_NAMES.flatMap((n) => ['inside', 'outside'].map((l) => `private ${l} ${n}`)),
];
// The one row that isn't a pass: A to B over the network, covered by Archil's isolation, cited word for word.
export const RUN3_COVERED = { 'network A to B': `covered: ${ARCHIL_ISOLATION}` };
const COVERED = RUN3_COVERED;
/** C's rows: exactly these, each passed, whenever C was made; none without C. */
const C_ROW = /^egress control C /;
export const RUN3_C_OUTCOMES = ['egress control C anthropic'];
const C_REFUSED = 'HTTP 403 sandbox_network_plan_required';
// Exact on purpose: any other answer (the code in another field, another status) is a general halt and a failed run,
// never a pass. Don't loosen it. Archil documents this code in compute/sandboxes/firewall.md (Free plan, HTTP 403).
/** Archil refused C, with exactly that answer, and nothing else about C is in the journal. */
function controlRefused(journal, names) {
  if (!names.controlSandbox) return false;
  const about = journal.entries.filter((e) => e.kind === 'sandbox' && e.name === names.controlSandbox);
  return about.length === 2 && about[0].op === 'intent' && about[1].op === 'refused' && about[1].why === C_REFUSED;
}

/**
 * Why the harness's outcome map is not positive evidence for this run: it must say passed, with a verdict that passed
 * every probe above and some egress probes, and evidence of the disks this run recorded for A and B (B's seeded
 * profile among them), mounted, from the same run as the map.
 */
export function run3MapFaults(map, { journal, names }) {
  if (!isObject(map) || map.passed !== true) return ['the outcome map does not say passed'];
  const why = [];
  const { verdict: v, evidence: e } = map;
  if (!isObject(v) || v.passed !== true || !Array.isArray(v.why) || v.why.length || !isObject(v.outcomes)) why.push('the verdict did not pass, or has no outcomes');
  else {
    const outcomes = Object.entries(v.outcomes);
    const ok = (k, o) => typeof o === 'string' && (k in COVERED ? o === COVERED[k] : o.startsWith('pass:'));
    const bad = outcomes.filter(([k, o]) => !ok(k, o)).map(([k]) => k);
    const missing = RUN3_OUTCOMES.filter((k) => !(k in v.outcomes));
    for (const layer of ['inside', 'outside']) if (!outcomes.some(([k]) => k.startsWith(`egress ${layer} `))) missing.push(`egress ${layer}`);
    if (names.controlSandbox) {
      const got = outcomes.map(([k]) => k).filter((k) => C_ROW.test(k)).sort();
      if (JSON.stringify(got) !== JSON.stringify([...RUN3_C_OUTCOMES].sort())) why.push(`control C's rows are not exactly: ${RUN3_C_OUTCOMES.join(', ')}`);
    }
    if (!names.controlSandbox && outcomes.some(([k]) => C_ROW.test(k))) why.push('the map has rows for control C, which this plan has not');
    if (bad.length) why.push(`outcomes not passed: ${bad.join(', ')}`);
    if (missing.length) why.push(`outcomes missing: ${missing.join(', ')}`);
  }
  if (!isObject(e) || typeof map.nonce !== 'string' || !map.nonce || e.nonce !== map.nonce) why.push('the evidence is not from the run that wrote the map');
  else {
    if (e.layout !== 'mounted' || e.bash !== 'worked') why.push('the evidence was not taken on mounted disks with Bash working');
    const id = new Map(journal.entries.filter((x) => x.op === 'created' && x.kind === 'disk').map((x) => [x.name, x.id]));
    const want = { a: names.disks.slice(0, 3).map((n) => id.get(n)), b: names.disks.slice(3).map((n) => id.get(n)) };
    // C's rows must come from the C this run created: the harness names its sandbox id.
    if (names.controlSandbox) {
      const cId = journal.entries.find((x) => x.op === 'created' && x.kind === 'sandbox' && x.name === names.controlSandbox)?.id;
      if (!cId || !isObject(e.controlC) || e.controlC.sandboxId !== cId) why.push("the evidence's control C is not the sandbox recorded for C");
    } else if (e.controlC !== undefined) why.push('the evidence has a control C, which this plan has not');
    for (const u of ['a', 'b']) {
      const got = e.cross?.disks?.[u];
      if (!Array.isArray(got) || JSON.stringify([...got].sort()) !== JSON.stringify([...want[u]].sort())) why.push(`the evidence's disks for ${u.toUpperCase()} are not the ones recorded for ${u.toUpperCase()}`);
    }
  }
  return why;
}

/**
 * The practice run stops its sandbox itself, unless it was killed (it took too long) or its stop failed. So here again, while the guard is
 * open: only what this run recorded as made, by its id and name. What still isn't shown to be stopped is in leftOpen, for a cleanup of its own.
 * @returns {Promise<string[]>} why a stop didn't work
 */
async function stopMade(api, journal, say, { tries = 3, wait = 5000 } = {}) {
  const pause = () => new Promise((r) => { setTimeout(r, wait); });
  // Killed while it asked for the sandbox: the guard may still be waiting for the answer, which has the id.
  for (let i = 0; i < 12 && journal.pending().some(({ kind }) => kind === 'sandbox'); i++) await pause();
  const errors = [];
  for (const { id, name } of journal.open().filter(({ kind }) => kind === 'sandbox')) {
    for (let i = 1; ; i++) {
      try { await stopRehearsalSandbox(api, id, name); say(`sandbox ${id}: stopped`); break; } catch (err) {
        if (i < tries) { await pause(); continue; }
        errors.push(`${id}: ${err.message}`);
        break;
      }
    }
  }
  return errors;
}

const count = (i) => `${i.disks.length} disks, ${i.sandboxes.length} sandboxes (${i.sandboxes.filter((s) => s.status === 'running').length} running)`;
const clashes = (inv, names) => [...inv.disks, ...inv.sandboxes].filter((x) => names.disks.includes(x.name) || names.sandboxes.includes(x.name));

/**
 * The run itself: inventory, image, gate, repro, inventory (run 3: inventory, security-run3.mjs on the pinned image,
 * inventory; shared folders: the same with shared-folders-run.mjs). Everything it does to Archil goes through the guard.
 * @returns {Promise<number>} 0 only if the gate and repro (or run 3, or the shared folders) passed and our sandboxes are inactive
 */
export async function runPlan({ plan, names, binding, dir, tree, target, apiKey, say, stdio = 'inherit', scripts = HERE }) {
  const file = (n) => path.join(dir, n);
  if (names.run3 && !existsSync(path.join(scripts, 'security-run3.mjs'))) throw new Error('security-run3.mjs is not in this commit');
  const save = (n, data) => writeFileSync(file(n), JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  const before = await inventory({ target, apiKey });
  say(`before: ${count(before)}`);
  const journal = startJournal(dir, binding, before);
  if (clashes(before, names).length) throw new Error(`plan names already exist: ${JSON.stringify(clashes(before, names))}`);
  const guard = await startGuard({ target, apiKey, journal, plan: names, before, ...(names.run3 ? { execLimit: 1 } : {}) });
  const summary = { commit: binding.commit, runId: plan.runId, ...(names.run3 ? { run3: null } : names.shared ? { shared: null } : { gate: null, repro: null }) };
  const child = (script, ids, imageId, out, minutes, args = []) => new Promise((resolve) => {
    // The child gets no key: only the guard can reach Archil.
    const p = spawn(process.execPath, [path.join(scripts, script), '--out', file(out), ...args], {
      stdio,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, ARCHIL_API_KEY: 'guarded', ARCHIL_REGION: plan.region,
        ARCHIE_GUARD_URL: guard.url, ARCHIE_SANDBOX_IMAGE_ID: imageId, ARCHIE_IDS: ids.join(','),
        ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}),
        NODE_OPTIONS: '--use-system-ca',
      },
    });
    const timer = setTimeout(() => { say(`${script} took over ${minutes} minutes; killed, so it did not clean up`); p.kill(); }, minutes * 60_000);
    p.on('close', (code) => { clearTimeout(timer); resolve(code); });
  });
  try {
    say('building the image…');
    const api = await createArchilApi({ apiKey: 'guarded', region: plan.region, baseUrl: guard.url });
    const imageId = await buildSandboxImage(api, { repoRoot: tree, runId: guard.imageNonce });
    if (names.run3) {
      summary.run3 = await child('security-run3.mjs', plan.run3, imageId, 'run3.txt', 30, ['--map', file('run3-map.json')]);
    } else if (names.shared) {
      summary.shared = await child('shared-folders-run.mjs', plan.shared, imageId, 'shared.json', 30);
      summary.stopErrors = await stopMade(api, journal, say);
    } else {
      summary.gate = await child('sandbox-gate.mjs', plan.gate, imageId, 'gate.txt', 30);
      const gateSandboxes = journal.open().filter(({ kind }) => kind === 'sandbox');
      const gateSandbox = gateSandboxes[0];
      const gateStopped = summary.gate === 0 && !guard.halted() && gateSandboxes.length === 1
        && sandboxIsInactive(await api.getSandbox(gateSandbox.id), gateSandbox);
      if (gateStopped) {
        summary.repro = await child('provision-repro.mjs', plan.repro, imageId, 'repro.json', 30);
      } else say('repro skipped: the gate did not pass cleanly');
    }
  } catch (err) {
    summary.error = err.message;
    summary.errorCause = causeOf(err);
  } finally {
    await guard.close();
  }
  summary.halted = guard.halted();
  summary.blocked = guard.refused;
  summary.unresolvedCreates = unresolvedCreates(journal);
  summary.recordedUntouchedDisks = journal.open().filter(({ kind }) => kind === 'disk').map(({ id, name }) => ({ id, name }));
  summary.images = journal.entries.filter((e) => e.op === 'created' && e.kind === 'image').map((e) => e.id);
  try {
    const after = await inventory({ target, apiKey });
    save('inventory-after.json', after);
    say(`after: ${count(after)}`);
    Object.assign(summary, compare(before, after, journal));
    summary.leftOpen = unverifiedSandboxes(after, journal, names);
  } catch (err) { summary.inventoryError = err.message; }
  if (names.run3) summary.run3Evidence = run3Evidence({ file, journal, guard, names });
  if (names.shared) summary.sharedEvidence = madeAsPlanned({ journal, guard, names });
  save('summary.json', summary);
  say(JSON.stringify(summary, null, 2));
  for (const s of summary.othersStatusChanged ?? []) say(`FLAG: sandbox ${s.name} (${s.id}), not ours, went from ${s.from} to ${s.to} during the run. Not touched.`);
  for (const x of summary.othersGone ?? []) say(`FLAG: ${x.kind} ${x.name} (${x.id}), not ours, disappeared during the run. Not touched by us.`);
  if (summary.leftOpen?.length) say(`LEFT BEHIND, ours: ${JSON.stringify(summary.leftOpen)}. Cleanup needs its own review of ${file('journal.jsonl')}.`);
  journal.close();
  const passed = names.run3 ? summary.run3 === 0 && summary.run3Evidence.length === 0
    : names.shared ? summary.shared === 0 && summary.sharedEvidence.length === 0 : summary.gate === 0 && summary.repro === 0;
  return passed && summary.leftOpen?.length === 0 && !summary.unresolvedCreates.some(({ kind }) => kind === 'sandbox') && !summary.inventoryError ? 0 : 1;
}

async function main() {
  const { values: v, positionals: [mode] } = parseArgs({
    allowPositionals: true,
    options: { plan: { type: 'string' }, 'plan-sha256': { type: 'string' }, commit: { type: 'string' }, 'journal-sha256': { type: 'string' } },
  });
  const stop = (why) => { console.error(`shared-account: ${why}`); process.exit(2); };
  if (!['inventory', 'run', 'cleanup'].includes(mode) || !v.plan) stop('usage: inventory|run|cleanup --plan FILE ...');
  const planText = readFileSync(v.plan, 'utf8');
  const plan = JSON.parse(planText);
  const names = planNames(plan);
  const target = TARGETS[plan.region] ?? stop(`region ${plan.region} is not allowed`);
  const apiKey = process.env.ARCHIL_API_KEY || stop('ARCHIL_API_KEY is not set');
  const say = (s) => console.log(s);

  if (mode === 'inventory') {
    const inv = await inventory({ target, apiKey });
    say(`${count(inv)}; plan names already there: ${clashes(inv, names).length}`);
    return;
  }
  if (sha256(planText) !== v['plan-sha256']) stop('the plan file is not the reviewed one');
  const git = (args, encoding = 'utf8') => {
    const r = spawnSync('git', ['-C', path.resolve(HERE, '../../..'), ...args], { encoding, maxBuffer: 1 << 29 });
    if (r.status !== 0) stop(`git ${args[0]} failed`);
    return r.stdout;
  };
  if (!/^[0-9a-f]{40}$/.test(v.commit ?? '') || git(['rev-parse', 'HEAD']).trim() !== v.commit || git(['status', '--porcelain']).trim()) {
    stop('HEAD is not the reviewed commit, or the tree has changes');
  }
  const binding = { planSha256: v['plan-sha256'], commit: v.commit, region: plan.region, runId: plan.runId };

  if (mode === 'cleanup') {
    const dir = path.join(path.dirname(realpathSync(v.plan)), `run-${plan.runId}`);
    const { journal, code } = await cleanupRun({ dir, binding, names, journalSha256: v['journal-sha256'], target, apiKey, say });
    journal.close();
    process.exitCode = code;
    return;
  }

  // Run 3's harness must be in the reviewed commit (HEAD, clean) before the run folder is claimed or anything is built.
  if (names.run3 && spawnSync('git', ['-C', path.resolve(HERE, '../../..'), 'cat-file', '-e', `${v.commit}:packages/provision/scripts/security-run3.mjs`]).status !== 0) {
    stop('security-run3.mjs is not in the reviewed commit');
  }
  const dir = claimRun(v.plan, plan);
  say(`run folder: ${dir}`);
  const tree = committedTree(git, v.commit);
  try {
    process.exitCode = await runPlan({ plan, names, binding, dir, tree, target, apiKey, say });
  } finally { rmSync(tree, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
