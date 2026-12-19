import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { sslMode as tlsMode } from '@archie/db';

export function psqlEnv(databaseUrl) {
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Invalid database URL');
  const sslMode = tlsMode(databaseUrl); // never unencrypted to another machine
  // Archil uses a publicly trusted certificate. libpq otherwise looks for a
  // per-user root.crt even inside the host image with system roots installed.
  const rootCert = url.searchParams.get('sslrootcert') ?? (sslMode === 'verify-full' ? 'system' : null);
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: sslMode,
    ...(url.searchParams.has('sslnegotiation') ? { PGSSLNEGOTIATION: url.searchParams.get('sslnegotiation') } : {}),
    ...(rootCert ? { PGSSLROOTCERT: rootCert } : {}),
  };
}

export async function postgresTool(command, args, databaseUrl, { input, output, signal } = {}) {
  const child = spawn(command, args, {
    env: psqlEnv(databaseUrl),
    signal,
    stdio: [input ? 'pipe' : 'ignore', output ? 'pipe' : 'ignore', 'ignore'],
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`${command} failed (${code})`)));
  });
  try {
    await Promise.all([done, input && pipeline(input, child.stdin), output && pipeline(child.stdout, output)]);
  } catch (err) {
    child.kill();
    // Connection details and SQL diagnostics can contain sensitive data.
    throw new Error(`${command} did not complete`, { cause: err });
  }
}
