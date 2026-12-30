// Names, labels and guest paths for everything provisioning creates. One place, so the guards that check a
// resource before deleting it and the code that creates it can't drift apart.

/** Guest paths inside a user's sandbox (docs/architecture.md, "Disks and sandbox per user"). */
export const GUEST = Object.freeze({
  home: '/mnt/archil/home',
  user: '/mnt/archil/user',
  bots: '/mnt/archil/bots',
  shared: '/mnt/archil/bots/shared', // next to the bots' disks: no run may look there (runtime-cc/src/settings.js). shared-folders.js
});

/** Where a run works whose answer others can read (runtime-cc's --channel-dir): a folder per bot, on no disk, created by sandbox/Dockerfile. */
export const CHANNEL_ROOT = '/var/lib/archie-channel';

/** The unprivileged account `archie-cc-run` runs as inside the sandbox (created by sandbox/Dockerfile). */
export const RUN_USER = Object.freeze({ name: 'archie', uid: 1001, gid: 1001 });

/** Debian's `nobody`, for an answer to somebody who isn't the owner: it can't open the owner's disks, and no run can look into its processes. */
export const GUEST_USER = Object.freeze({ uid: 65534, gid: 65534 });

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PREFIX_RE = /^[a-z][a-z0-9-]{0,14}$/;

export function assertId(kind, id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new TypeError(`${kind} id must be a lowercase uuid, got ${JSON.stringify(id)}`);
  return id;
}

/**
 * Resource names for one deployment. `prefix` separates environments sharing an Archil account
 * (e.g. "archie" in production, "archie-test" for the repro script).
 * @param {string} [prefix]
 */
export function namesFor(prefix = 'archie') {
  if (!PREFIX_RE.test(prefix)) throw new TypeError(`name prefix must match ${PREFIX_RE}, got ${JSON.stringify(prefix)}`);
  const ours = Object.freeze({ app: 'archie-bot', env: prefix });
  return Object.freeze({
    prefix,
    /** What every sandbox of this deployment carries, whoever it is for. */
    deploymentLabels: ours,
    homeDisk: (userId) => `${prefix}-h-${assertId('user', userId)}`,
    profileDisk: (userId) => `${prefix}-u-${assertId('user', userId)}`,
    sharedDisk: (userId) => `${prefix}-f-${assertId('user', userId)}`,
    botDisk: (botId) => `${prefix}-b-${assertId('bot', botId)}`,
    sandbox: (userId) => `${prefix}-s-${assertId('user', userId)}`,
    /** Labels every sandbox we create carries; deletion checks them. */
    sandboxLabels: (userId, extra = {}) => ({ ...ours, user: assertId('user', userId), ...extra }),
    botPath: (botId) => `${GUEST.bots}/${assertId('bot', botId)}`,
  });
}
