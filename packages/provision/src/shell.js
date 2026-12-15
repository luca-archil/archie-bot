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
