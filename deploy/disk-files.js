// Files on our hosting disks without S3: Spindle's key reaches only Archil's control host, so reads use its files
// API (archil-disk-control.js readFile) and writes use serverless exec on the disk (exec). A write is sent in pieces
// of at most CHUNK_BYTES, because Archil caps a command at 100 KiB and base64 adds a third.
//
// Every command here is built from fixed text, a checked key and base64, and runs as the disk's owner (never as
// root: started as anyone else it switches with setpriv, and fails if it can't). It follows no link: the staging
// folder, the backup's folder and the file itself must be what they claim. The pieces collect in a staging folder
// with a random name; the last command checks the size and sha256 of the whole, then renames it over the key.
//
// Every command is also bounded in time, so none can outlive the operator's lock on the deployment record: it
// refuses to start after its start-by time (Unix seconds, at most START_WITHIN_S ahead), and is killed RUN_LIMIT_S
// after it starts. When a piece gets no clear answer, writeDiskFile waits until that piece can no longer be running
// (plus CLOCK_SLACK_S for clocks that differ) before it cleans up or says it failed.
//
// Those bounds count on the exec VM's clock agreeing with ours. So a write first asks a VM the time, every piece
// says the time it started, and the write stops if any answer is more than MAX_SKEW_S off: well inside CLOCK_SLACK_S.
import { createHash, randomBytes } from 'node:crypto';

/** Who owns our hosting disks' roots (archil.js makes them so) and so every file written on them. */
export const DISK_OWNER = Object.freeze({ uid: 1000, gid: 1000 });
export const CHUNK_BYTES = 48 * 1024;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const RUN_LIMIT_S = 60;
export const START_WITHIN_S = 30;
export const CLOCK_SLACK_S = 30;
export const MAX_SKEW_S = 10;
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(\.[A-Za-z0-9]{1,16})?$/;
const STAGE = /^\.archie-up-[0-9a-f]{16}$/;

function splitKey(key) {
  const parts = typeof key === 'string' ? key.split('/') : [];
  const [folder, name] = parts.length === 2 ? parts : [undefined, parts[0]];
  if (parts.length > 2 || (folder !== undefined && !FOLDER.test(folder)) || !NAME.test(name ?? '')) {
    throw new TypeError(`bad file key: ${JSON.stringify(key)}`);
  }
  return { folder, name };
}

function checkOwner({ uid, gid }) {
  for (const [n, v] of Object.entries({ uid, gid })) if (!Number.isInteger(v) || v < 0 || v > 65535) throw new TypeError(`bad ${n}: ${v}`);
}

function checkStartBy(startBy) {
  if (!Number.isSafeInteger(startBy) || startBy < 0) throw new TypeError(`bad start-by time: ${startBy}`);
}

function asOwner({ uid, gid }, startBy, lines) {
  checkStartBy(startBy);
  return [
    'now=$(date +%s); echo "archie-clock $now"',
    `if ! [ "$now" -le ${startBy} ] 2>/dev/null; then echo 'archie: too late to start, or no clock' >&2; exit 4; fi`,
    `if [ "$(id -u):$(id -g)" = '${uid}:${gid}' ]; then as=; else as='setpriv --reuid=${uid} --regid=${gid} --clear-groups --'; fi`,
    `exec timeout -s KILL ${RUN_LIMIT_S} $as sh -s <<'ARCHIE'`,
    'set -euC',
    'umask 077',
    'no() { echo "archie: $1" >&2; exit 3; }',
    'cd -P /mnt/archil',
    ...lines,
    'ARCHIE',
  ].join('\n');
}

const isFolder = (path, what) => `if [ -L '${path}' ] || [ ! -d '${path}' ]; then no '${what} is not a folder'; fi`;

/**
 * One piece of a file write. first: makes the staging folder (it must not exist yet). last: { key, size, sha256,
 * mode } checks the whole and puts it in place.
 */
export function chunkCommand({ owner, startBy, stage, chunk, first = false, last }) {
  checkOwner(owner);
  if (!STAGE.test(stage)) throw new TypeError('bad staging folder');
  if (!(chunk instanceof Uint8Array) || chunk.length > CHUNK_BYTES) throw new RangeError('bad chunk');
  const lines = first ? [`mkdir -m 700 '${stage}'`, `: > '${stage}/f'`] : [isFolder(stage, 'the staging folder')];
  lines.push(
    `if [ -L '${stage}/f' ] || [ ! -f '${stage}/f' ]; then no 'the staging file is not a regular file'; fi`,
    `printf %s '${Buffer.from(chunk).toString('base64')}' | base64 -d >> '${stage}/f'`,
  );
  if (last) {
    const { folder, name } = splitKey(last.key);
    if (!Number.isInteger(last.size) || last.size < 0 || !/^[0-9a-f]{64}$/.test(last.sha256)) throw new TypeError('bad size or hash');
    if (!Number.isInteger(last.mode) || last.mode < 0 || last.mode > 0o777) throw new TypeError(`bad mode: ${last.mode}`);
    const target = folder ? `${folder}/${name}` : name;
    lines.push(
      `if [ "$(wc -c < '${stage}/f')" != ${last.size} ]; then no 'the file arrived with the wrong size'; fi`,
      `if [ "$(sha256sum < '${stage}/f' | cut -c1-64)" != ${last.sha256} ]; then no 'the file arrived changed'; fi`,
      ...(folder ? [
        `if [ -L '${folder}' ]; then no 'the folder is a link'; fi`,
        `if [ ! -e '${folder}' ]; then mkdir -m 700 '${folder}'; fi`,
        isFolder(folder, 'the folder'),
      ] : []),
      `if [ -L '${target}' ] || { [ -e '${target}' ] && [ ! -f '${target}' ]; }; then no 'the file is not a regular file'; fi`,
      `chmod ${last.mode.toString(8)} '${stage}/f'`,
      `mv -fT '${stage}/f' '${target}'`,
      `rmdir '${stage}'`,
      // On disk before the answer comes back, so the answer means the file is there.
      'sync -f . 2>/dev/null || sync',
    );
  }
  return asOwner(owner, startBy, lines);
}

/** Removes a staging folder a failed write left behind. */
export function dropStageCommand({ owner, startBy, stage }) {
  checkOwner(owner);
  if (!STAGE.test(stage)) throw new TypeError('bad staging folder');
  return asOwner(owner, startBy, [`if [ -L '${stage}' ]; then no 'the staging folder is a link'; fi`, `rm -rf -- '${stage}'`]);
}

/**
 * Writes value at key through exec(command) → { exitCode, stderr }. A failed piece stops the write and its staging
 * folder is removed if possible; the key is only ever replaced whole. If a piece got no clear answer (exec threw),
 * this waits until it can no longer run before it cleans up and throws, and says the file may have been replaced.
 */
export async function writeDiskFile(exec, key, value, { owner, fence, mode = 0o600, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  splitKey(key);
  checkOwner(owner);
  // fence(untilMs) durably records, before a piece leaves, when it will surely have ended (exec-fence.js).
  if (typeof fence !== 'function') throw new TypeError('A write through exec needs a fence');
  const bytes = Buffer.from(value);
  if (bytes.length > MAX_FILE_BYTES) {
    throw new RangeError(`${key} is ${bytes.length} bytes; a write through exec takes at most ${MAX_FILE_BYTES}`);
  }
  const stage = `.archie-up-${randomBytes(8).toString('hex')}`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const count = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
  let unsureUntil = 0; // ms: by then no piece without a clear answer can still be running
  // The VM's time, from an answer that says it, must fall between our send and our receipt, give or take MAX_SKEW_S.
  const checkClock = (r, sentAt) => {
    const said = /^archie-clock (\d{1,12})$/m.exec(String(r?.stdout ?? ''));
    if (!said) throw new Error(`writing ${key}: the exec answer did not say its clock`);
    const at = Number(said[1]) * 1000;
    if (at < sentAt - (MAX_SKEW_S + 1) * 1000 || at > now() + MAX_SKEW_S * 1000) {
      throw new Error(`writing ${key}: the exec VM's clock is more than ${MAX_SKEW_S} s from ours, so its time bounds can't be trusted`);
    }
  };
  const run = async (make) => {
    const startBy = Math.floor(now() / 1000) + START_WITHIN_S;
    const endsBy = (startBy + RUN_LIMIT_S + CLOCK_SLACK_S) * 1000;
    await fence(endsBy);
    const sentAt = now();
    let r;
    try { r = await exec(make(startBy)); } catch (error) {
      unsureUntil = Math.max(unsureUntil, endsBy);
      throw error;
    }
    if (r?.exitCode !== 4) checkClock(r, sentAt);
    if (r?.exitCode !== 0) throw new Error(`writing ${key} exited ${r?.exitCode}: ${String(r?.stderr ?? '').slice(0, 300)}`);
  };
  {
    const sentAt = now();
    checkClock(await exec('echo "archie-clock $(date +%s)"'), sentAt); // writes nothing
  }
  const waitOut = async () => { while (now() < unsureUntil) await sleep(Math.min(unsureUntil - now(), 10_000)); };
  try {
    for (let i = 0; i < count; i++) {
      await run((startBy) => chunkCommand({
        owner, startBy, stage, chunk: bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES), first: i === 0,
        last: i === count - 1 ? { key, size: bytes.length, sha256, mode } : undefined,
      }));
    }
  } catch (error) {
    const unsure = unsureUntil > 0;
    await waitOut();
    await run((startBy) => dropStageCommand({ owner, startBy, stage })).catch(() => {});
    await waitOut();
    if (!unsure) throw error;
    throw new Error(`writing ${key}: Archil gave no clear answer for a piece; waited until none could still run. `
      + `${key} may or may not have been replaced`, { cause: error });
  }
}
