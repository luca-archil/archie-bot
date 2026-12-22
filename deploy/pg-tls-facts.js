import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import { sslMode } from '@archie/db';

const run = promisify(execFile);
// A Debian package version: digits and dots, then a revision ("19.1-1.pgdg13+1"). A bare host or address cannot match.
const VERSION_WORDS = String.raw`(?:unknown|(?:\d+:)?\d+(?:\.\d+)*-[0-9A-Za-z.+~]{1,24})`;
const VERSION = new RegExp(`^${VERSION_WORDS}$`);
const MODES = ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'];
const STATE = '(?:ok|empty|missing)';
// The whole fixed format, nothing else: what the start writes and what diagnose accepts back.
export const FACTS_PATTERN = new RegExp(
  `^installed libpq ${VERSION_WORDS}; installed openssl ${VERSION_WORDS}; bundle ${STATE}; service certenv (?:none|(?:file|dir|node)(?:\\+(?:file|dir|node)){0,2})(?: certfile ${STATE})?; sslmode (?:${MODES.join('|')}|other); root (?:system|file|none); port (?:443|other)$`,
);
const modeWord = (mode) => (MODES.includes(mode) ? mode : 'other');

const packageVersion = async (names, { exec = run } = {}) => {
  for (const name of names) {
    try {
      const { stdout } = await exec('dpkg-query', ['-W', '-f=${Version}', name], { timeout: 5000, env: { PATH: process.env.PATH } });
      if (VERSION.test(stdout.trim()) && stdout.trim() !== 'unknown') return stdout.trim();
    } catch { /* not installed under this name */ }
  }
  return 'unknown';
};
const fileState = async (path) => stat(path).then((s) => (s.isFile() && s.size > 0 ? 'ok' : 'empty'), () => 'missing');

/**
 * Fixed words about the TLS setup the database tools run in, for the start's log and failed.json when the backup stops
 * on a TLS error: which libpq and OpenSSL packages are installed (the tool can load others through LD_LIBRARY_PATH), whether a CA bundle is there, whether the service environment points
 * OpenSSL or Node at its own roots (psqlEnv strips these from the tool's environment), and the modes the URL asks for. Names, paths, hosts and passwords are never in it:
 * every value is a version string, a yes/no or one of a fixed list.
 * @param {{ databaseUrl: string, env?: NodeJS.ProcessEnv, exec?: Function, bundle?: string }} input
 */
export async function pgTlsFacts({ databaseUrl, env = process.env, exec = run, bundle = '/etc/ssl/certs/ca-certificates.crt' }) {
  const url = new URL(databaseUrl);
  const root = url.searchParams.get('sslrootcert');
  const certEnv = [['SSL_CERT_FILE', 'file'], ['SSL_CERT_DIR', 'dir'], ['NODE_EXTRA_CA_CERTS', 'node']].filter(([name]) => env[name]).map(([, word]) => word);
  const certFile = env.SSL_CERT_FILE ? await fileState(env.SSL_CERT_FILE) : null;
  const facts = [
    `installed libpq ${await packageVersion(['libpq5'], { exec })}`,
    `installed openssl ${await packageVersion(['libssl3t64', 'libssl3'], { exec })}`,
    `bundle ${await fileState(bundle)}`,
    `service certenv ${certEnv.length ? certEnv.join('+') : 'none'}${certFile ? ` certfile ${certFile}` : ''}`,
    `sslmode ${modeWord(sslMode(databaseUrl))}`,
    `root ${root === null ? (sslMode(databaseUrl) === 'verify-full' ? 'system' : 'none') : root === 'system' ? 'system' : 'file'}`,
    `port ${(url.port || '5432') === '443' ? '443' : 'other'}`,
  ].join('; ');
  return FACTS_PATTERN.test(facts) ? facts : 'unavailable';
}
