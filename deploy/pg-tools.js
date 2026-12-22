import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { isLocalDatabase, sslMode as tlsMode } from '@archie/db';

// The OpenSSL file the tools use for a database on another machine (see the file for why).
export const OPENSSL_CONF_PATH = fileURLToPath(new URL('./pg-openssl.cnf', import.meta.url));

export function psqlEnv(databaseUrl) {
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Invalid database URL');
  const sslMode = tlsMode(databaseUrl); // never unencrypted to another machine
  // Archil uses a publicly trusted certificate. libpq otherwise looks for a
  // per-user root.crt even inside the host image with system roots installed.
  const rootCert = url.searchParams.get('sslrootcert') ?? (sslMode === 'verify-full' ? 'system' : null);
  // Archil's Postgres (port 443) answers only a TLS handshake that starts at once ("direct", libpq 17 and newer): with
  // the classic SSLRequest first, it closes the connection. Every database on another machine therefore gets direct TLS,
  // and nothing else: a URL that asks for plain negotiation is refused, never quietly followed. A local stand-in keeps
  // libpq's default. An older libpq ignores the setting and fails to connect; it never falls back to plain text, since
  // the sslmode above never allows it.
  const remote = !isLocalDatabase(databaseUrl);
  const negotiation = url.searchParams.get('sslnegotiation');
  if (remote && negotiation !== null && negotiation !== 'direct') throw new Error('Database URL: sslnegotiation must be direct for another machine');
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    // An unpacked client outside the image's (an operator's own pg_dump) needs its own libpq; without this it loads the system one.
    ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: sslMode,
    // libpq may try GSS encryption before TLS when the operator has Kerberos credentials: off for another machine, so
    // the only way in is the TLS above.
    ...(remote ? { PGSSLNEGOTIATION: 'direct', PGGSSENCMODE: 'disable', OPENSSL_CONF: OPENSSL_CONF_PATH } : negotiation !== null ? { PGSSLNEGOTIATION: negotiation } : {}),
    ...(rootCert ? { PGSSLROOTCERT: rootCert } : {}),
  };
}

/** A client tool's major version ("pg_dump (PostgreSQL) 17.6" is 17), for the start's day log; no database involved. */
export function toolMajor(command, { timeoutMs = 5000 } = {}) {
  const env = { PATH: process.env.PATH, ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}) };
  return new Promise((resolve, reject) => {
    execFile(command, ['--version'], { env, timeout: timeoutMs }, (error, stdout) => {
      if (error) { reject(error); return; }
      const major = /\)\s+(\d{1,3})(?:\.\d+)?/.exec(String(stdout))?.[1];
      if (major) resolve(Number(major));
      else reject(Object.assign(new Error('Unrecognized version'), { code: 'TOOL_VERSION' }));
    });
  });
}

// What a failed tool's stderr says, as one class from a fixed list (hosting-reason.js TOOL_CLASSES). The text itself
// can hold addresses, names or SQL, so it is only matched here, in memory, and never printed or kept.
const STDERR_CLASSES = [
  ['library', /symbol lookup error|undefined symbol|error while loading shared libraries/i],
  ['version-mismatch', /version mismatch/i],
  ['root-certificate', /root certificate/i],
  // TLS failures, finest first: each is a fixed class, and none of the text is kept. A bare "tls" is what is left.
  ['client-cert', /client certificate|alert certificate required|could not (?:load|read) (?:SSL )?(?:certificate|private key)|private key file/i],
  ['hostname', /does not match host name|certificate for .* does not match|hostname mismatch/i],
  ['cert-verify', /certificate verify failed|self[- ]signed|unable to get (?:local )?issuer|certificate has expired|unknown ca|bad certificate|unable to verify/i],
  ['alpn', /no application protocol|\balpn (?:negotiation|protocol|extension)|application protocol/i],
  ['protocol', /wrong version number|unsupported protocol|protocol version|no protocols available/i],
  ['handshake', /server closed the connection unexpectedly|EOF detected|unexpected eof|SSL SYSCALL|connection (?:was )?(?:closed|reset)/i],
  ['tls', /\bSSL\b|\bTLS\b|certificate/i],
  ['auth', /authentication failed|pg_hba\.conf|no password supplied/i],
  ['connect', /could not connect|connection refused|could not translate host name|timeout expired|timed out|network is unreachable|no route to host/i],
  ['snapshot', /snapshot/i],
  ['permission', /permission denied|must be owner/i],
];
export const stderrClass = (text) => STDERR_CLASSES.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other';
const STDERR_LIMIT = 16 * 1024;

export async function postgresTool(command, args, databaseUrl, { input, output, signal } = {}) {
  const child = spawn(command, args, {
    env: psqlEnv(databaseUrl),
    signal,
    stdio: [input ? 'pipe' : 'ignore', output ? 'pipe' : 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { if (stderr.length < STDERR_LIMIT) stderr += String(chunk).slice(0, STDERR_LIMIT - stderr.length); });
  let exit = null;
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => { exit = code; return code === 0 ? resolve() : reject(new Error(`${command} failed (${code})`)); });
  });
  try {
    await Promise.all([done, input && pipeline(input, child.stdin), output && pipeline(child.stdout, output)]);
  } catch (err) {
    child.kill();
    // Connection details and SQL diagnostics can contain sensitive data: only the exit code and a class go on.
    const error = new Error(`${command} did not complete`, { cause: err });
    error.toolName = command;
    error.toolExit = Number.isInteger(exit) ? exit : undefined;
    error.toolClass = err?.code === 'ENOENT' && exit === null ? 'missing' : stderrClass(stderr);
    throw error;
  }
}
