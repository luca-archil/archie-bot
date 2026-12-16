import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { Archil } from 'disk';
import { postgres } from '@archildata/postgres';
import { readHostingSettings, authenticatedRecord, hostingPlan, confirmHostingPlan } from './archil-plan.js';
import { createDiskControl } from './archil-disk-control.js';
import { createImageControl } from './archil-image-control.js';
import { createHostingGuard } from './archil-guard.js';
import { deploymentRecord } from './archil.js';

function flock(fd) {
  return new Promise((resolve, reject) => {
    const helper = spawn('flock', ['--exclusive', '--timeout', '10', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    helper.once('error', reject);
    helper.once('close', (code) => code === 0 ? resolve() : reject(new Error('Cannot lock the deployment record')));
  });
}

export async function runHostingOperation({ action, planOnly, settingsFile, recordFile, backup, confirmed, operate }) {
  const codeRoot = await realpath(fileURLToPath(new URL('..', import.meta.url)));
  const git = (args) => execFileSync('git', args, { cwd: codeRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const root = await realpath(git(['rev-parse', '--show-toplevel']));
  if (root !== codeRoot) throw new Error('Hosting commands must run from their own reviewed checkout');
  const settings = await realpath(settingsFile);
  const journalFolder = await realpath(dirname(recordFile));
  const outside = (path) => {
    const fromRoot = relative(root, path);
    return fromRoot === '..' || fromRoot.startsWith('../') || isAbsolute(fromRoot);
  };
  if (!outside(settings) || !outside(journalFolder)
      || ((await stat(settings)).mode & 0o077) || ((await stat(journalFolder)).mode & 0o077)) {
    throw new Error('Keep the private settings and deployment record outside the checkout');
  }
  const cfg = await readHostingSettings(settings);
  const storage = deploymentRecord(recordFile);
  const record = authenticatedRecord(storage, cfg);
  git(['diff', '--quiet', 'HEAD', '--']);
  const revision = git(['rev-parse', 'HEAD']);
  const lock = await open(`${recordFile}.lock`, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await flock(lock.fd);
    const state = await record.read();
    if (action !== 'status') {
      const plan = hostingPlan({ action, cfg, state, recordFile, revision, backup });
      console.log(JSON.stringify(plan, null, 2));
      if (planOnly) return;
      confirmHostingPlan(plan, confirmed);
      const pendingImage = action === 'create' ? 'image' : action === 'update' ? 'replacementImage' : null;
      if (state.pending && (state.pending !== pendingImage || !state.entries?.[state.pending])) {
        throw new Error('An earlier create needs reconciliation');
      }
    }
    const archil = new Archil({
      region: cfg.region, apiKey: cfg.apiKey, timeout: 30,
      baseUrl: 'https://control.green.us-west-2.aws.prod.archil.com',
      s3BaseUrl: 'https://s3.green.us-west-2.aws.prod.archil.com',
    });
    const guard = createHostingGuard({
      archil, postgres: postgres(archil), diskControl: createDiskControl(cfg), imageControl: createImageControl(cfg), record, cfg,
    });
    return await operate({ guard, record, cfg, state });
  } finally { await lock.close(); }
}

export function confirmedArgument(args) {
  if (args.length !== 2 || args[0] !== '--confirm' || !/^[a-f0-9]{64}$/.test(args[1])) {
    throw new Error('A confirmed plan fingerprint is required');
  }
  return args[1];
}
