import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import { sslMode } from '@archie/db';

const run = promisify(execFile);
const VERSION = /^[0-9A-Za-z.+~:-]{1,32}$/;
export const FACTS_PATTERN = /^[\w ,.;:+~=-]{1,200}$/;

const packageVersion = async (names, { exec = run } = {}) => {
  for (const name of names) {
    try {
      const { stdout } = await exec('dpkg-query', ['-W', '-f=${Version}', name], { timeout: 5000, env: { PATH: process.env.PATH } });
      if (VERSION.test(stdout.trim())) return stdout.trim();
    } catch { /* not installed under this name */ }
  }
  return 'unknown';
};
const fileState = async (path) => stat(path).then((s) => (s.isFile() && s.size > 0 ? 'ok' : 'empty'), () => 'missing');

/**
 * Fixed words about the TLS setup the database tools run in, for the start's log and failed.json when the backup stops
 * on a TLS error: which libpq and OpenSSL the tool loads, whether a CA bundle is there, whether the platform points
 * OpenSSL or Node at its own roots, and the modes the URL asks for. Names, paths, hosts and passwords are never in it:
 * every value is a version string, a yes/no or one of a fixed list.
 * @param {{ databaseUrl: string, env?: NodeJS.ProcessEnv, exec?: Function, bundle?: string }} input
 */
export async function pgTlsFacts({ databaseUrl, env = process.env, exec = run, bundle = '/etc/ssl/certs/ca-certificates.crt' }) {
  const url = new URL(databaseUrl);
  const root = url.searchParams.get('sslrootcert');
  const certEnv = [['SSL_CERT_FILE', 'file'], ['SSL_CERT_DIR', 'dir'], ['NODE_EXTRA_CA_CERTS', 'node']].filter(([name]) => env[name]).map(([, word]) => word);
  const certFile = env.SSL_CERT_FILE ? await fileState(env.SSL_CERT_FILE) : null;
  const facts = [
    `libpq ${await packageVersion(['libpq5'], { exec })}`,
    `openssl ${await packageVersion(['libssl3t64', 'libssl3'], { exec })}`,
    `bundle ${await fileState(bundle)}`,
    `certenv ${certEnv.length ? certEnv.join('+') : 'none'}${certFile ? ` certfile ${certFile}` : ''}`,
    `sslmode ${sslMode(databaseUrl)}`,
    `root ${root === null ? (sslMode(databaseUrl) === 'verify-full' ? 'system' : 'none') : root === 'system' ? 'system' : 'file'}`,
    `port ${(url.port || '5432') === '443' ? '443' : 'other'}`,
  ].join('; ');
  return FACTS_PATTERN.test(facts) ? facts : 'unavailable';
}
