#!/usr/bin/env node
// Runs step 4's gate, then the repro, on an Archil account that holds other people's resources. Everything goes
// through lib/archil-guard.mjs, which can only create the plan's names and only touch what this run created.
//
//   shared-account.mjs inventory --plan FILE --dir DIR                      read-only
//   shared-account.mjs run       --plan FILE --plan-sha256 HEX --commit SHA --dir DIR
//   shared-account.mjs cleanup   --plan FILE --plan-sha256 HEX --commit SHA --dir DIR     deletes what journal.jsonl lists
//
// DIR gets inventory-before/after.json, journal.jsonl (every id, saved as it is created), gate.txt, repro.json and
// summary.json. A run needs a DIR without a journal. Plan: { runId, region, gate: [user, bot, bot], repro: [...] }.
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createArchilApi, buildSandboxImage, namesFor } from '../src/index.js';
import { inventory, openJournal, startGuard } from './lib/archil-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGETS = { 'aws-us-west-2': 'https://control.green.us-west-2.aws.prod.archil.com' };

/** The exact names a plan may create. */
export function planNames(plan) {
  const of = (prefix, [user, ...bots]) => {
    const n = namesFor(prefix);
    return { disks: [n.homeDisk(user), n.profileDisk(user), ...bots.map((b) => n.botDisk(b))], sandboxes: [n.sandbox(user)] };
  };
  if (!/^[0-9a-f]{16}$/.test(plan.runId)) throw new Error('plan: bad runId');
  if (plan.gate.length !== 3 || plan.repro.length !== 3) throw new Error('plan: gate and repro need [user, bot, bot]');
  const [g, r] = [of('archie-gate', plan.gate), of('archie-test', plan.repro)];
  const names = { runId: plan.runId, disks: [...g.disks, ...r.disks], sandboxes: [...g.sandboxes, ...r.sandboxes] };
  if (new Set([...names.disks, ...names.sandboxes]).size !== 10) throw new Error('plan: names are not distinct');
  return names;
}

/** Stop and delete what the journal lists as created and not deleted, by exact id, checking each name first. */
export async function cleanupJournal(api, journal, say) {
  const open = journal.open();
  for (const e of open.filter((x) => x.kind === 'sandbox')) {
    const s = await api.getSandbox(e.id);
    if (s && s.name !== e.name) throw new Error(`sandbox ${e.id} is named ${s.name}, expected ${e.name}; stopped`);
    if (s && !['stopped', 'failed', 'exited'].includes(s.status)) await api.stopSandbox(e.id);
    say(`sandbox ${e.id}: ${(await api.deleteSandbox(e.id)) ? 'deleted' : 'already gone'}`);
  }
  for (const e of open.filter((x) => x.kind === 'disk')) {
    const d = await api.getDisk(e.id);
    if (d && d.name !== e.name) throw new Error(`disk ${e.id} is named ${d.name}, expected ${e.name}; stopped`);
    say(`disk ${e.id}: ${(await api.deleteDisk(e.id)) ? 'deleted' : 'already gone'}`);
  }
}

/** What changed between two inventories, split into ours (in the journal) and others'. */
export function compare(before, after, journal) {
  const out = { oursLeft: [], othersGone: [], othersNew: [] };
  for (const [kind, key] of [['disk', 'disks'], ['sandbox', 'sandboxes']]) {
    const [b, a] = [new Set(before[key].map((x) => x.id)), new Set(after[key].map((x) => x.id))];
    for (const x of after[key]) if (journal.has(kind, x.id)) out.oursLeft.push({ kind, ...x });
    for (const x of after[key]) if (!b.has(x.id) && !journal.has(kind, x.id)) out.othersNew.push({ kind, ...x });
    for (const x of before[key]) if (!a.has(x.id)) out.othersGone.push({ kind, ...x });
  }
  return out;
}

async function main() {
  const { values: v, positionals: [mode] } = parseArgs({
    allowPositionals: true,
    options: { plan: { type: 'string' }, 'plan-sha256': { type: 'string' }, commit: { type: 'string' }, dir: { type: 'string' } },
  });
  const stop = (why) => { console.error(`shared-account: ${why}`); process.exit(2); };
  if (!['inventory', 'run', 'cleanup'].includes(mode) || !v.plan || !v.dir) stop('usage: inventory|run|cleanup --plan FILE --dir DIR ...');
  const planText = readFileSync(v.plan, 'utf8');
  const plan = JSON.parse(planText);
  const names = planNames(plan);
  const target = TARGETS[plan.region] ?? stop(`region ${plan.region} is not allowed`);
  const apiKey = process.env.ARCHIL_API_KEY || stop('ARCHIL_API_KEY is not set');
  mkdirSync(v.dir, { recursive: true });
  const file = (n) => path.join(v.dir, n);
  const save = (n, data) => writeFileSync(file(n), JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  const say = (s) => console.log(s);
  const count = (i) => `${i.disks.length} disks, ${i.sandboxes.length} sandboxes`;
  const clashes = (inv) => [...inv.disks, ...inv.sandboxes].filter((x) => names.disks.includes(x.name) || names.sandboxes.includes(x.name));

  if (mode === 'inventory') {
    const inv = await inventory({ target, apiKey });
    save('inventory-check.json', inv);
    say(`${count(inv)}; plan names already there: ${clashes(inv).length}`);
    return;
  }
  if (createHash('sha256').update(planText).digest('hex') !== v['plan-sha256']) stop('the plan file is not the reviewed one');
  const git = (...a) => spawnSync('git', ['-C', HERE, ...a], { encoding: 'utf8' }).stdout.trim();
  if (!v.commit || git('rev-parse', 'HEAD') !== v.commit || git('status', '--porcelain')) stop('HEAD is not the reviewed commit, or the tree has changes');

  if (mode === 'cleanup') {
    if (!existsSync(file('journal.jsonl')) || !existsSync(file('inventory-before.json'))) stop('no journal or inventory in this folder');
    const before = JSON.parse(readFileSync(file('inventory-before.json'), 'utf8'));
    const journal = openJournal(file('journal.jsonl'));
    const guard = await startGuard({ target, s3Target: '', apiKey, journal, plan: names, before, cleanupOnly: true });
    try {
      await cleanupJournal(await createArchilApi({ apiKey: 'guarded', region: plan.region, baseUrl: guard.url }), journal, say);
    } finally { await guard.close(); }
    const after = await inventory({ target, apiKey });
    save('inventory-after-cleanup.json', after);
    const diff = compare(before, after, journal);
    say(`ours left: ${JSON.stringify(diff.oursLeft)}`);
    for (const e of journal.entries.filter((x) => x.op === 'unclear')) say(`UNCLEAR create, not touched: ${e.kind} ${e.name}`);
    for (const e of journal.pending()) say(`create with no recorded outcome, not touched: ${e.kind} ${e.name}`);
    process.exitCode = diff.oursLeft.length ? 1 : 0;
    return;
  }

  if (existsSync(file('journal.jsonl'))) stop('this folder already has a journal; a run needs a new one');
  const before = await inventory({ target, apiKey });
  save('inventory-before.json', before);
  say(`before: ${count(before)}`);
  if (clashes(before).length) stop(`plan names already exist: ${JSON.stringify(clashes(before))}`);

  const journal = openJournal(file('journal.jsonl'));
  const guard = await startGuard({ target, s3Target: target.replace('//control.', '//s3.'), apiKey, journal, plan: names, before });
  const summary = { commit: v.commit, runId: plan.runId, gate: null, repro: null };
  const child = (script, ids, imageId, out, minutes) => new Promise((resolve) => {
    // The child gets no key: only the guard can reach Archil.
    const p = spawn(process.execPath, [path.join(HERE, script), '--out', file(out)], {
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, ARCHIL_API_KEY: 'guarded', ARCHIL_REGION: plan.region,
        ARCHIE_GUARD_URL: guard.url, ARCHIL_S3_BASE_URL: guard.s3Url, ARCHIE_SANDBOX_IMAGE_ID: imageId, ARCHIE_IDS: ids.join(','),
        ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}),
        NODE_OPTIONS: '--use-system-ca',
      },
    });
    const timer = setTimeout(() => p.kill(), minutes * 60_000);
    p.on('close', (code) => { clearTimeout(timer); resolve(code); });
  });
  try {
    say('building the image…');
    const api = await createArchilApi({ apiKey: 'guarded', region: plan.region, baseUrl: guard.url });
    const imageId = await buildSandboxImage(api, { runId: plan.runId });
    summary.gate = await child('sandbox-gate.mjs', plan.gate, imageId, 'gate.txt', 30);
    if (summary.gate === 0 && !guard.halted() && !journal.open().length) {
      summary.repro = await child('provision-repro.mjs', plan.repro, imageId, 'repro.json', 30);
    } else say('repro skipped: the gate did not pass cleanly');
  } catch (err) {
    summary.error = err.message;
  } finally {
    await guard.close();
  }
  summary.halted = guard.halted();
  summary.blocked = guard.refused;
  summary.leftOpen = journal.open().map(({ kind, id, name }) => ({ kind, id, name }));
  summary.images = journal.entries.filter((e) => e.op === 'created' && e.kind === 'image').map((e) => e.id);
  try {
    const after = await inventory({ target, apiKey });
    save('inventory-after.json', after);
    say(`after: ${count(after)}`);
    Object.assign(summary, compare(before, after, journal));
  } catch (err) { summary.inventoryError = err.message; }
  save('summary.json', summary);
  say(JSON.stringify(summary, null, 2));
  process.exitCode = summary.gate === 0 && summary.repro === 0 && !summary.leftOpen.length && !summary.oursLeft?.length && !summary.inventoryError ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
