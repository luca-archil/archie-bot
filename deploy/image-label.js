// Before any write, read what the selected image says about its release settings file, from the registry, by digest.
// The image build sets the label to the sha256 of the deploy/live-settings.json it carries (and CI checks the label against the
// file inside the image). The operator verifies every byte it reads against its digest, so the label cannot come from anywhere
// but the image the digest names. Only a public GHCR image is read: anonymous pull token, no operator secret.
import { createHash } from 'node:crypto';
import { HostingRefusal } from './hosting-reason.js';

export const SETTINGS_LABEL = 'org.archie.release-settings';
// Set in the Dockerfile: this image gives each program its own database login (deploy/runtime-logins.js), and marks those logins with the
// attempt the operator starts it for, so that a failed first switch can be cleaned up (switch-logins.js).
export const LOGINS_LABEL = 'org.archie.database-logins';
export const LOGINS_VALUE = 'program-attempt';
// Set in the Dockerfile too: this image migrates the database to where the gateway reads only named tables and columns (0028), and its
// gateway asks for no more. Own Discord apps' tokens are only ever there with such an image running (archil-plan.js requireDiscordKeyStep).
export const READS_LABEL = 'org.archie.gateway-reads';
export const READS_VALUE = 'named-columns';
// And this: with the list in its start command, the image goes by the list of people in the database. One without it goes by the
// lists in the environment, where somebody the owner has removed since may still be (archil-plan.js requirePeopleFloor).
export const PEOPLE_LABEL = 'org.archie.people-list';
export const PEOPLE_VALUE = 'database';
// And this: the launcher takes a secrets file (secrets-file.js). Asked for only once one is in use.
export const SECRETS_LABEL = 'org.archie.secrets-file';
export const SECRETS_VALUE = 'sealed-1';
export const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const SOURCE = /^ghcr\.io\/([a-z0-9][a-z0-9._/-]*)@(sha256:[0-9a-f]{64})$/;
const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

export async function readImageLabels(source, { fetchImpl = fetch } = {}) {
  const match = SOURCE.exec(String(source));
  if (!match) throw new HostingRefusal('IMAGE_LABEL', {}, 'Only a ghcr.io image pinned by digest can be checked against the release settings');
  const [, repository, digest] = match;
  const get = async (url, headers, expect) => {
    const response = await fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new HostingRefusal('IMAGE_LABEL', {}, 'The registry did not return the image\'s manifest');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (expect && sha(bytes) !== expect) throw new HostingRefusal('IMAGE_LABEL', {}, 'The registry returned bytes that do not match their digest');
    return bytes;
  };
  const token = JSON.parse((await get(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}:pull`, {})).toString('utf8')).token;
  if (typeof token !== 'string' || !token) throw new HostingRefusal('IMAGE_LABEL', {}, 'The registry gave no pull token');
  const auth = { Authorization: `Bearer ${token}` };
  const manifestOf = async (id) => JSON.parse((await get(`https://ghcr.io/v2/${repository}/manifests/${id}`, { ...auth, Accept: MANIFESTS }, id)).toString('utf8'));
  let manifest = await manifestOf(digest);
  if (Array.isArray(manifest.manifests)) {
    const child = manifest.manifests.find((entry) => entry?.platform?.os === 'linux' && entry.platform.architecture === 'amd64');
    if (!child || !/^sha256:[0-9a-f]{64}$/.test(child.digest)) throw new HostingRefusal('IMAGE_LABEL', {}, 'The image has no linux/amd64 manifest');
    manifest = await manifestOf(child.digest);
  }
  const configDigest = manifest?.config?.digest;
  if (!/^sha256:[0-9a-f]{64}$/.test(configDigest ?? '')) throw new HostingRefusal('IMAGE_LABEL', {}, 'The image manifest names no config');
  const config = JSON.parse((await get(`https://ghcr.io/v2/${repository}/blobs/${configDigest}`, auth, configDigest)).toString('utf8'));
  return config?.config?.Labels ?? {};
}

export async function readImageSettingsHash(source, options) { return settingsOf(await readImageLabels(source, options)); }
const settingsOf = ({ [SETTINGS_LABEL]: label }) => (typeof label === 'string' && /^[a-f0-9]{64}$/.test(label) ? label : undefined);

/** Refuse before any write unless the selected image carries exactly the release settings file the plan shows. */
export async function checkImageSettings(cfg, options = {}) {
  if (!cfg.releaseSettings || cfg.healthOnly) return;
  const labels = await readImageLabels(cfg.source, options);
  const label = settingsOf(labels);
  if (label !== cfg.releaseSettings) {
    throw new HostingRefusal('SETTINGS_MISMATCH', {}, label === undefined
      ? 'The selected image carries no release settings label (an image from before the release settings file)'
      : 'The selected image carries another release settings file than the plan\'s');
  }
  requireFloor(labels, options);
}

/** Refuse unless the image says that it gives each program its own database login, and that its gateway reads by name only. */
export async function checkImageFloor(source, options = {}) { requireFloor(await readImageLabels(source, options), options); }
/** secretsFile: whether the service runs with one now. people: whether its start goes by the list of people in the database (archil-plan.js peopleLaunch). */
function requireFloor(labels, { secretsFile = false, people = false }) {
  if (secretsFile && labels[SECRETS_LABEL] !== SECRETS_VALUE) throw new HostingRefusal('SECRETS_LABEL', {}, 'The selected image does not know the secrets file that is in use');
  if (labels[LOGINS_LABEL] !== LOGINS_VALUE) throw new HostingRefusal('LOGINS_MISSING', {}, 'The selected image would run its programs on the admin database login');
  if (labels[READS_LABEL] !== READS_VALUE) throw new HostingRefusal('READS_MISSING', {}, 'The selected image does not say that its gateway reads only named tables and columns');
  if (people && labels[PEOPLE_LABEL] !== PEOPLE_VALUE) throw new HostingRefusal('PEOPLE_MISSING', {}, 'The selected image does not say that it goes by the list of people in the database');
}
