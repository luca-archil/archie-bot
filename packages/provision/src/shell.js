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

/**
 * The one command that writes a file on a disk through Archil's serverless exec (`POST /api/disks/{id}/exec`, on
 * the control host), for trusted code outside the user's sandbox. The exec mounts only that disk, at /mnt/archil.
 * The text goes in as base64, so nothing in it reaches the shell. Nothing is followed through a link: the folder
 * must be a real folder (made with mode 700 and the owner when missing), and the key must be missing or a regular
 * file; anything else stops the command (exit 3) before it writes. The text is written into a new folder with a
 * random name (mktemp -d, mode 700, owned by the exec's user), given its owner and mode there, then renamed over
 * the key. key: "NAME.md" or "folder/NAME.md". The guard rebuilds this exact string to check an exec it passes on.
 */
export function fileWriteCommand(key, text, { uid, gid, mode }) {
  const m = FILE_KEY.exec(key);
  if (!m) throw new TypeError(`bad file key: ${JSON.stringify(key)}`);
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > MAX_FILE_BYTES) throw new RangeError(`file text is ${bytes.length} bytes; at most ${MAX_FILE_BYTES}`);
  for (const [n, v] of Object.entries({ uid, gid })) if (!Number.isInteger(v) || v < 0 || v > 65535) throw new TypeError(`bad ${n}: ${v}`);
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new TypeError(`bad mode: ${mode}`);
  const [, dir, name] = m;
  const owner = `${uid}:${gid}`;
  const q = (x) => shellQuote([x]);
  return [
    'set -euC',
    'no() { echo "archie: $1" >&2; exit 3; }',
    'cd -P /mnt/archil',
    ...(dir ? [
      `if [ -L ${q(dir)} ]; then no 'the folder is a link'; fi`,
      `if [ ! -e ${q(dir)} ]; then mkdir -m 700 ${q(dir)}; chown -h ${owner} ${q(dir)}; fi`,
      `if [ -L ${q(dir)} ] || [ ! -d ${q(dir)} ]; then no 'the folder is not a folder'; fi`,
      `cd -P ${q(dir)}`,
    ] : []),
    `if [ -L ${q(name)} ] || { [ -e ${q(name)} ] && [ ! -f ${q(name)} ]; }; then no 'the file is not a regular file'; fi`,
    't=$(mktemp -d .archie-XXXXXXXXXX)',
    `printf %s ${q(bytes.toString('base64'))} | base64 -d > "$t/f"`,
    `chown -h ${owner} "$t/f"`,
    `chmod ${mode.toString(8)} "$t/f"`,
    `mv -f "$t/f" ${q(name)}`,
    'rmdir "$t"',
  ].join('\n');
}
