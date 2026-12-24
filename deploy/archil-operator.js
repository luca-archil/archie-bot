import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { Archil } from 'disk';
import { postgres } from '@archildata/postgres';
import { readReleaseSettings, withReleaseSettings } from './live-settings.js';
import { readHostingSettings, authenticatedRecord, hostingPlan, confirmHostingPlan, takesSwitchBack } from './archil-plan.js';
import { createDiskControl } from './archil-disk-control.js';
import { createImageControl } from './archil-image-control.js';
import { createHostingGuard } from './archil-guard.js';
import { deploymentRecord } from './archil.js';
import { HostingRefusal } from './hosting-reason.js';
import { createExecFence } from './exec-fence.js';
import { checkImageSettings } from './image-label.js';
import { usedFile } from './secrets-file.js';

function flock(fd) {
  return new Promise((resolve, reject) => {
    const helper = spawn('flock', ['--exclusive', '--timeout', '10', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    helper.once('error', reject);
    helper.once('close', (code) => code === 0 ? resolve() : reject(new Error('Cannot lock the deployment record')));
  });
}

export async function verifyHostingCheckout(directory = fileURLToPath(new URL('..', import.meta.url))) {
  const codeRoot = await realpath(directory);
  // An unrelated GIT_DIR/GIT_WORK_TREE can otherwise pass the root check
  // while supplying the approved commit from a different repository.
  const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (args) => execFileSync('git', args, {
    cwd: codeRoot, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const root = await realpath(git(['rev-parse', '--show-toplevel']));
  if (root !== codeRoot) throw new Error('Hosting commands must run from their own reviewed checkout');
  git(['diff', '--quiet', 'HEAD', '--']);
  return { root, revision: git(['rev-parse', 'HEAD']) };
}

export async function runHostingOperation({ action, planOnly, settingsFile, recordFile, backup, writtenAt, secret, confirmed, operate, checkImage = checkImageSettings }) {
  const { root, revision } = await verifyHostingCheckout();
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
  const cfg = withReleaseSettings(await readHostingSettings(settings), readReleaseSettings());
  const storage = deploymentRecord(recordFile);
  const record = authenticatedRecord(storage, cfg);
  const lock = await open(`${recordFile}.lock`, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await flock(lock.fd);
    const fence = createExecFence(`${recordFile}.fence`);
    const state = await record.read();
    // It sends nothing to Archil and changes nothing in the database, so there is no plan to confirm; but it writes the record, so it
    // waits for what an earlier operator left running, and keeps out of an operation that is not finished.
    if (action === 'isolation-check') {
      await fence.waitOut();
      if (state.pending || state.replacementImage) throw new HostingRefusal('PENDING_OPERATION', {}, 'An earlier operation is not finished');
    } else if (!['status', 'diagnose'].includes(action)) {
      const plan = hostingPlan({ action, cfg, state, recordFile, revision, backup, writtenAt, secret });
      console.log(JSON.stringify(plan, null, 2));
      if (planOnly) return;
      confirmHostingPlan(plan, confirmed);
      const pendingImage = action === 'create' ? 'image' : action === 'update' ? 'replacementImage' : null;
      // An earlier operator may have died with a write piece still running: let it end before anything is sent.
      await fence.waitOut();
      const imageToDrop = action === 'clear-pending' && !state.pending && state.entries?.replacementImage;
      const loginsToEnd = action === 'clear-pending' && !state.pending && state.loginSwitch;
      const changeToGiveUp = action === 'clear-pending' && !state.pending && state.secretsChange;
      if (['clear-pending', 'adopt'].includes(action) ? !imageToDrop && !loginsToEnd && !changeToGiveUp && !['app', 'keeper'].includes(state.pending)
        : state.pending && (state.pending !== pendingImage || !state.entries?.[state.pending])) {
        throw new HostingRefusal('PENDING_OPERATION', {}, 'An earlier create needs reconciliation');
      }
    }
    // The selected image must carry exactly the release file the plan shows, read from the registry by digest, before any write.
    // Only an update that takes an unfinished first switch back starts no selected image, and must work without the registry.
    if (['create', 'discord-key-remove', 'people'].includes(action) || (action === 'update' && !takesSwitchBack(state))) {
      await checkImage(cfg, { secretsFile: action === 'people' || (action !== 'discord-key-remove' && usedFile(state.secretsFile) !== undefined), people: action === 'people' || state.peopleList !== undefined });
    }
    const archil = new Archil({
      region: cfg.region, apiKey: cfg.apiKey, timeout: 30,
      baseUrl: 'https://control.green.us-west-2.aws.prod.archil.com',
    });
    const guard = createHostingGuard({
      archil, postgres: postgres(archil), diskControl: createDiskControl(cfg), imageControl: createImageControl(cfg), record, cfg, fence,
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
