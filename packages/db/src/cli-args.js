// Argument parsing for bin/migrate.js, kept separate so it can be tested without a database.
// Strict on purpose: a typo must never turn into a rollback.

const USAGE = 'usage: migrate.js up | status | down [--steps N | --all]';

/**
 * @param {string[]} argv  arguments after the script name
 * @returns {{ cmd: 'up' | 'status' } | { cmd: 'down', steps: number }}  steps is Infinity only for --all
 */
export function parseMigrateArgs(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'up' || cmd === 'status') {
    if (rest.length) throw new Error(`"${cmd}" takes no arguments, got: ${rest.join(' ')}\n${USAGE}`);
    return { cmd };
  }
  if (cmd !== 'down') throw new Error(`${cmd === undefined ? 'missing command' : `unknown command "${cmd}"`}\n${USAGE}`);

  let steps = null;
  let all = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--all') {
      if (all) throw new Error(`--all given twice\n${USAGE}`);
      all = true;
    } else if (arg === '--steps') {
      if (steps !== null) throw new Error(`--steps given twice\n${USAGE}`);
      const value = rest[++i];
      if (value === undefined) throw new Error(`--steps needs a value\n${USAGE}`);
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new Error(`--steps must be a positive integer, got "${value}"\n${USAGE}`);
      }
      steps = Number(value);
    } else {
      throw new Error(`unknown argument "${arg}"\n${USAGE}`);
    }
  }
  if (all && steps !== null) throw new Error(`use --steps or --all, not both\n${USAGE}`);
  return { cmd: 'down', steps: all ? Infinity : steps ?? 1 };
}
