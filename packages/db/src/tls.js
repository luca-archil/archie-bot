// Every connection to a database on another machine is encrypted: a password or a row never crosses the network in the
// clear. Only a database on this machine (tests, a local stand-in) may go without.

/** Hosts that are this machine. An empty host is a Unix socket. */
const LOCAL = new Set(['', 'localhost', '127.0.0.1', '::1']);
/** libpq modes that never fall back to plain text. */
const ENCRYPTED = new Set(['require', 'verify-ca', 'verify-full']);

/** @param {URL} url */
const isLocal = (url) => LOCAL.has(url.hostname.replace(/^\[|\]$/g, '')) && (!url.searchParams.has('host') || url.searchParams.get('host').startsWith('/'));

/** True for a database on this machine (tests, a local stand-in). @param {string} databaseUrl */
export const isLocalDatabase = (databaseUrl) => isLocal(new URL(databaseUrl));

/**
 * The sslmode to use for a database URL. Another machine gets require when the URL names none; disable, allow, prefer
 * or anything else is refused, since each of them can send the login unencrypted. A local database keeps what it says.
 * The error never holds the URL: it has the password in it.
 * @param {string} databaseUrl
 */
export function sslMode(databaseUrl) {
  const url = new URL(databaseUrl);
  const mode = url.searchParams.get('sslmode');
  if (isLocal(url)) return mode ?? 'prefer';
  if (mode === null) return 'require';
  if (!ENCRYPTED.has(mode)) throw new Error(`Database URL: sslmode=${mode.replace(/[^a-z-]/g, '').slice(0, 20)} would let it connect unencrypted; use require or verify-full`);
  return mode;
}

/**
 * The connection string for node-postgres. It reads sslmode its own way (require verifies, and a URL without one is
 * never encrypted), so the mode is set and read the libpq way, as pg_dump and psql do.
 * @param {string} databaseUrl
 */
export function pgConnectionString(databaseUrl) {
  const url = new URL(databaseUrl);
  if (isLocal(url)) return databaseUrl;
  url.searchParams.set('sslmode', sslMode(databaseUrl));
  url.searchParams.set('uselibpqcompat', 'true');
  return url.toString();
}
