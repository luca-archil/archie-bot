// Phase 0 skeleton for the Slack per-bot apps' co-location (step F): which user each program runs as, what environment each gets, and
// where its secret file is. Nothing starts from here yet and nothing is deployed; deploy/probe-slack-coloc.js proves the layout with real
// users on a rehearsal. The three programs are separate entrypoints, so whether they share a service or not is a deployment choice.
//
// The service gives every process the same environment, so a secret is never in the environment: each program gets only the PATH of its own
// file, in a closed folder of root's on local disk (never the data disk), the file owned by that program's user, mode 0400.
import { chmod, chown, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { USERS, requireTrusted } from './isolate.js';

export const SLACK_ROLES = Object.freeze({
  receiver: 'slackReceiver', // holds signing keys only
  sender: 'slackSender', // holds send tokens only
  manager: 'slackManager', // holds the provider credential only
});
const BASE = ['PATH', 'NODE_ENV', 'TZ', 'LANG', 'HOME'];
const upper = (role) => role.toUpperCase();
/** The names of the two things each role is given besides the base: the path of its own secret file and its own database login. */
export const fileVar = (role) => `ARCHIE_SLACK_${upper(role)}_FILE`;
export const databaseVar = (role) => `ARCHIE_SLACK_${upper(role)}_DATABASE_URL`;

/** The environment a role's program starts with: the base names, its file path and its database login, nothing else. */
export function slackChildEnv(role, env) {
  if (!Object.hasOwn(SLACK_ROLES, role)) throw new Error(`unknown Slack program: ${String(role)}`);
  const out = {};
  for (const name of [...BASE, fileVar(role), databaseVar(role)]) if (typeof env[name] === 'string') out[name] = env[name];
  return out;
}

/**
 * As root, before anything starts: a new closed folder (root's, 0711: searchable, not listable) under the checked runtime folder, and in it one
 * file per program, owned by that program's user, 0400. `secrets` is { receiver, sender, manager } as strings or buffers. The folder must be on
 * a different device than `dataDir` (the data disk): plaintext never goes there, whatever its owners and modes say. Nothing is set in `env`
 * until every file is in place, and a failure part-way removes the folder it made. Returns { parent, paths } and sets each
 * ARCHIE_SLACK_<ROLE>_FILE in `env` only on success.
 */
export async function prepareSlackSecrets({ env, secrets, dataDir, runtime = tmpdir(), getuid = () => process.getuid(), remove = rm, trusted = requireTrusted, chownParent = chown }) {
  if (getuid() !== 0) throw new Error('Slack program files can only be prepared as root: refusing');
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('the data disk folder must be named, to keep the files off it');
  if ((await stat(runtime)).dev === (await stat(dataDir)).dev) throw new Error('the runtime folder is on the data disk: refusing');
  await trusted(runtime);
  const parent = await mkdtemp(join(runtime, 'archie-slack-'));
  try {
    await chownParent(parent, 0, 0);
    await chmod(parent, 0o711);
    const paths = {};
    for (const [role, name] of Object.entries(SLACK_ROLES)) {
      const file = join(parent, `${role}.secret`);
      const handle = await open(file, 'wx', 0o400);
      try { await handle.writeFile(secrets[role] ?? ''); await handle.chown(USERS[name].uid, USERS[name].gid); await handle.chmod(0o400); } finally { await handle.close(); }
      paths[role] = file;
    }
    for (const [role, file] of Object.entries(paths)) env[fileVar(role)] = file;
    return { parent, paths };
  } catch (error) {
    try {
      await remove(parent, { recursive: true, force: true });
    } catch (cleanup) {
      // Plaintext may still be on disk: say so, and name the exact folder this call made (never its contents) for the operator to remove.
      throw Object.assign(new Error(`Slack program files: setup failed and cleanup is incomplete, remove ${parent}`), { cause: error, leftover: parent, cleanupError: cleanup });
    }
    throw error;
  }
}
