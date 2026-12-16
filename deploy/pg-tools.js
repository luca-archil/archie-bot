import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';

export function psqlEnv(databaseUrl) {
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Invalid database URL');
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: url.searchParams.get('sslmode') ?? 'prefer',
    ...(url.searchParams.has('sslnegotiation') ? { PGSSLNEGOTIATION: url.searchParams.get('sslnegotiation') } : {}),
    ...(url.searchParams.has('sslrootcert') ? { PGSSLROOTCERT: url.searchParams.get('sslrootcert') } : {}),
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
