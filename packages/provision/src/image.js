// Builds the per-user sandbox image: sandbox/Dockerfile plus a build context with the runner from this repo.
// Archil builds it (no registry needed) and returns an image id for createProvisioner({ imageId }).
import { cp, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SANDBOX_DIR = path.resolve(HERE, '../sandbox');
export const REPO_ROOT = path.resolve(HERE, '../../..');
/** The workspaces archie-cc-run needs at run time (runtime-cc → @archie/runtime → @archie/core). */
export const RUNNER_WORKSPACES = Object.freeze(['packages/core', 'runtime', 'runtime-cc']);

/**
 * Write the build context into a new temp folder: the runner workspaces (with runtime-cc's tests, which the
 * gate runs and the repro's fake claude uses), a package.json naming them, and bin/ (fake-claude, run-group).
 * @returns {Promise<string>} the folder; the caller removes it
 */
export async function writeBuildContext(repoRoot = REPO_ROOT) {
  const dir = await mkdtemp(path.join(tmpdir(), 'archie-image-'));
  const skip = (src) => !src.split(path.sep).includes('node_modules');
  for (const ws of RUNNER_WORKSPACES) {
    await cp(path.join(repoRoot, ws), path.join(dir, ws), { recursive: true, filter: skip });
  }
  const root = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'archie-sandbox', private: true, type: 'module', engines: root.engines, workspaces: [...RUNNER_WORKSPACES],
  }, null, 2) + '\n');
  await mkdir(path.join(dir, 'bin'));
  for (const f of ['fake-claude', 'run-group']) await cp(path.join(SANDBOX_DIR, f), path.join(dir, 'bin', f));
  return dir;
}

/**
 * Build the image with Archil. Throws unless the build is ready. The same files give the same image id; `runId`
 * adds a label that makes it a new one.
 */
export async function buildSandboxImage(api, { repoRoot = REPO_ROOT, runId } = {}) {
  let dockerfile = await readFile(path.join(SANDBOX_DIR, 'Dockerfile'), 'utf8');
  if (runId) dockerfile += `\nLABEL archie.run=${runId}\n`;
  const contextDir = await writeBuildContext(repoRoot);
  try {
    const image = await api.buildImage({ dockerfile, contextDir });
    if (image.status !== 'ready') throw new Error(`sandbox image build ${image.status}: ${image.failureReason ?? 'no reason given'}`);
    return image.imageId;
  } finally {
    await rm(contextDir, { recursive: true, force: true });
  }
}
