// POSIX shell quoting for the command string Archil's exec takes. Every argument is single-quoted, so no
// argument (an event's text, a path) is ever interpreted by the shell.

/** @param {string[]} argv */
export function shellQuote(argv) {
  if (!Array.isArray(argv) || argv.length === 0) throw new TypeError('argv must be a non-empty array');
  return argv
    .map((a) => {
      if (typeof a !== 'string') throw new TypeError(`argv entries must be strings, got ${typeof a}`);
      if (a.includes('\0')) throw new TypeError('argv entries must not contain NUL');
      return `'${a.replaceAll("'", `'\\''`)}'`;
    })
    .join(' ');
}

const FILE_KEY = /^(?:([a-z0-9][a-z0-9_-]{0,63})\/)?([A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md)$/;
/** The most text fileWriteCommand takes: Archil caps a command at 100 KiB, and base64 adds a third. */
export const MAX_FILE_BYTES = 64 * 1024;
/** A file write must start within this many seconds of being built, and is killed after RUN_LIMIT_S of running. */
export const START_WITHIN_S = 30;
export const RUN_LIMIT_S = 20;

/**
 * The one command that writes a file on a disk through Archil's serverless exec (`POST /api/disks/{id}/exec`, on
 * the control host), for trusted code outside the user's sandbox. The exec mounts only that disk, at /mnt/archil.
 *
 * - Time: it does nothing if it starts after startBy (Unix seconds; an exec can wait in a queue), and it is killed
 *   after RUN_LIMIT_S. So once startBy + RUN_LIMIT_S has passed it can no longer change anything, whatever became
 *   of the request: archil.js keeps the user's lock past that whenever the answer was unclear.
 * - Who: everything runs as the file's owner (uid:gid), never as root. Started as anyone else, it switches with
 *   setpriv first, and fails if it can't. The disk's root belongs to that user, so whatever someone with the same
 *   user does to the folder meanwhile (links, renames), the write can only do what they could do already.
 * - What: the text goes in as base64, so nothing in it reaches the shell. Nothing is followed through a link: the
 *   folder must be a real folder (made with mode 700 when missing), and the key must be missing or a regular file;
 *   anything else stops the command (exit 3) before it writes. The text is written into a new folder with a random
 *   name (mktemp -d), given its mode there, then renamed over the key (mv -T: never into a folder).
 *
 * key: "NAME.md" or "folder/NAME.md". The guard rebuilds this exact string to check an exec it passes on.
 */
export function fileWriteCommand(key, text, { uid, gid, mode, startBy }) {
  const m = FILE_KEY.exec(key);
  if (!m) throw new TypeError(`bad file key: ${JSON.stringify(key)}`);
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > MAX_FILE_BYTES) throw new RangeError(`file text is ${bytes.length} bytes; at most ${MAX_FILE_BYTES}`);
  for (const [n, v] of Object.entries({ uid, gid })) if (!Number.isInteger(v) || v < 0 || v > 65535) throw new TypeError(`bad ${n}: ${v}`);
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new TypeError(`bad mode: ${mode}`);
  if (!Number.isInteger(startBy) || startBy < 0) throw new TypeError(`bad startBy: ${startBy}`);
  const [, dir, name] = m;
  const q = (x) => shellQuote([x]);
  return [
    // Fails closed: a clock that can't be read, or reads as anything but a number, stops it too.
    `if ! [ "$(date +%s)" -le ${startBy} ] 2>/dev/null; then echo 'archie: too late to start, or no clock' >&2; exit 4; fi`,
    `if [ "$(id -u):$(id -g)" = '${uid}:${gid}' ]; then as=; else as='setpriv --reuid=${uid} --regid=${gid} --clear-groups --'; fi`,
    `exec timeout -s KILL ${RUN_LIMIT_S} $as sh -s <<'ARCHIE'`,
    'set -euC',
    'umask 077',
    'no() { echo "archie: $1" >&2; exit 3; }',
    'cd -P /mnt/archil',
    ...(dir ? [
      `if [ -L ${q(dir)} ]; then no 'the folder is a link'; fi`,
      `if [ ! -e ${q(dir)} ]; then mkdir -m 700 ${q(dir)}; fi`,
      `if [ -L ${q(dir)} ] || [ ! -d ${q(dir)} ]; then no 'the folder is not a folder'; fi`,
      `cd -P ${q(dir)}`,
    ] : []),
    `if [ -L ${q(name)} ] || { [ -e ${q(name)} ] && [ ! -f ${q(name)} ]; }; then no 'the file is not a regular file'; fi`,
    't=$(mktemp -d .archie-XXXXXXXXXX)',
    `printf %s ${q(bytes.toString('base64'))} | base64 -d > "$t/f"`,
    `chmod ${mode.toString(8)} "$t/f"`,
    `mv -fT "$t/f" ${q(name)}`,
    'rmdir "$t"',
    'ARCHIE',
  ].join('\n');
}
