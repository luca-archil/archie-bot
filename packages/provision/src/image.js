// Builds the per-user sandbox image: sandbox/Dockerfile plus a build context with the runner from this repo.
// Archil builds it (no registry needed) and returns an image id for createProvisioner({ imageId }).
import { cp, mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX = 'packages/provision/sandbox';
export const REPO_ROOT = path.resolve(HERE, '../../..');
export const SANDBOX_DIR = path.join(REPO_ROOT, SANDBOX);
/** The workspaces archie-cc-run needs at run time (runtime-cc → @archie/runtime → @archie/core). */
export const RUNNER_WORKSPACES = Object.freeze(['packages/core', 'runtime', 'runtime-cc']);

/**
 * The approved images from before a run could be given what was said earlier (`event.context`). Their runner writes the
 * whole event to a log on the bot's disk and never shows Claude the context, so they are given none. The list is
 * complete: every image built since can take it.
 */
export const IMAGES_WITHOUT_CONTEXT = Object.freeze([
  '521871a2339c050c85b6fc95cd1bdc3105fafa11d2a990c8cd485d5ee06c9f3d',
  '1881511b117a5fe67ca7e72ba9be856dbb9d5082c13de241466c151994cd6109',
]);

/**
 * The approved images from before tools could go through the relay: their mount-tools takes no grant, and their mcpfs gives
 * up on a call after 5 seconds, long before a person can answer. With the relay on, bots on these have no tools. The list
 * is complete: every image built since can do both.
 */
export const IMAGES_WITHOUT_RELAY = Object.freeze([
  '32513215304fed2f1ea4855605c22db5e168cce81df4c6a467e6a96e7ca9de6c',
  ...IMAGES_WITHOUT_CONTEXT,
]);

/**
 * The approved images from before a run could be kept from the bot's notes in a channel: their runner refuses --channel-dir.
 * There the bot is only told what not to do with them. The list is complete: every image built since can do it.
 */
export const IMAGES_WITHOUT_CHANNELS = Object.freeze([
  'd8515566af0163d71b0ae1712ea9b4a8d21974ee0932c3d93eb8f259171ccc83',
  'f474786ffe30048b7fb4a3002ab035a213e6a9dfa85becb85c058b7d52c91b5a',
  ...IMAGES_WITHOUT_RELAY,
]);

/**
 * The approved images from before a run could be given the files people sent: their runner refuses --files-dir. There the bot is
 * only told what they are called. The list is complete: every image built since can open them.
 */
export const IMAGES_WITHOUT_FILES = Object.freeze([
  'a9e76d8557c3162e106fc0a89baaa1d33d49ea00187c13497403a11ae3dc62c3',
  ...IMAGES_WITHOUT_CHANNELS,
]);

/**
 * The approved images from before a bot could be kept from searching the web: their runner refuses --no-web. While one of these is approved nobody can
 * turn it off, and a bot for which it is off isn't started on one. The list is complete: every image built since can do it.
 */
export const IMAGES_WITHOUT_NO_WEB = Object.freeze([
  '28a9577273553afad784761132a584f8dea6d9115b9f4e2e07a820997874eb23',
  'a419d009a4b10a7df46f3803f1a9c5bf2d7f6ad9d08a7f77feafd979ab24f31e',
  ...IMAGES_WITHOUT_FILES,
]);

/**
 * Write the build context into a new temp folder: the runner workspaces (with runtime-cc's tests, which the
 * gate runs and the repro's fake claude uses), a package.json naming them, and bin/ (fake-claude, run-group, mount-tools, check-tools, archie).
 * @returns {Promise<string>} the folder; the caller removes it
 */
export async function writeBuildContext(repoRoot = REPO_ROOT, { runId } = {}) {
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
  for (const f of ['fake-claude', 'run-group', 'mount-tools', 'check-tools', 'archie']) await cp(path.join(repoRoot, SANDBOX, f), path.join(dir, 'bin', f));
  if (runId) await writeFile(path.join(dir, 'archie-run'), `${runId}\n`);
  return dir;
}

/**
 * Build the image with Archil. Throws unless the build is ready. The same files give the same image id; `runId`
 * goes into the Dockerfile and the context, so the build can't match an earlier image.
 */
export async function buildSandboxImage(api, { repoRoot = REPO_ROOT, runId } = {}) {
  let dockerfile = await readFile(path.join(repoRoot, SANDBOX, 'Dockerfile'), 'utf8');
  if (runId) dockerfile += `\nLABEL archie.run=${runId}\n`;
  const contextDir = await writeBuildContext(repoRoot, { runId });
  try {
    const image = await api.buildImage({ dockerfile, contextDir });
    if (image.status !== 'ready') throw new Error(`sandbox image build ${image.status}: ${image.failureReason ?? 'no reason given'}`);
    return image.imageId;
  } finally {
    await rm(contextDir, { recursive: true, force: true });
  }
}
