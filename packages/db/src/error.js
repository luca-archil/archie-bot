import pg from 'pg';

const summaries = new Map(Object.entries({
  '22001': 'Value is too long',
  '22P02': 'Invalid value format',
  '23502': 'Missing required value',
  '23503': 'Foreign key violation',
  '23505': 'Unique constraint violation',
  '23514': 'Check constraint violation',
  '23P01': 'Exclusion constraint violation',
  '25P03': 'Idle transaction timed out',
  '28000': 'Database sign-in refused',
  '28P01': 'Database sign-in refused',
  '3D000': 'Database does not exist',
  '40001': 'Serialization failure',
  '40P01': 'Deadlock detected',
  '42601': 'SQL syntax error',
  '42703': 'Column does not exist',
  '42P01': 'Table does not exist',
  '42501': 'Database permission denied',
  '53300': 'Too many database connections',
  '55P03': 'Lock unavailable',
  '57014': 'Query canceled or timed out',
  '57P01': 'Database shut down',
  '57P03': 'Database is starting up or shutting down',
  DB_CLOSED: 'Database connection is closed',
  DB_BACKOFF: 'Database reconnect is backed off',
  DB_QUERY_TIMEOUT: 'Database query timed out',
  DB_POOL_SIZE: 'ARCHIE_DB_POOL_MAX must be a whole number from 1 to 50',
  TIMEOUT: 'Database operation timed out',
  ECONNREFUSED: 'Connection refused',
  ECONNRESET: 'Connection reset',
  EPIPE: 'Connection closed',
  ETIMEDOUT: 'Connection timed out',
  ENOTFOUND: 'Database hostname not found',
  EAI_AGAIN: 'Database hostname lookup failed',
  EHOSTUNREACH: 'Database host unreachable',
  ENETUNREACH: 'Database network unreachable',
  CERT_HAS_EXPIRED: 'Database certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'Database certificate is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'Database certificate chain is self-signed',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Database certificate verification failed',
  ERR_TLS_CERT_ALTNAME_INVALID: 'Database certificate hostname mismatch',
}));

const errorNames = new Set(['Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError', 'AggregateError']);
const identifier = /^[a-z_][a-z0-9_]{0,62}$/;

/** Use SQLSTATE summaries and structured schema metadata. Raw driver messages may include values or the DSN. */
export function dbError(error) {
  const database = error instanceof pg.DatabaseError;
  const code = summaries.has(error?.code) || (database && /^[0-9A-Z]{5}$/.test(error.code)) ? error.code : null;
  const fields = { error: summaries.get(code) ?? (database ? 'PostgreSQL error' : 'Operation failed') };
  if (code) fields.code = code;
  else if (/^Connection terminated due to connection timeout\b|^timeout exceeded when trying to connect$/.test(error?.message ?? '')) {
    fields.error = 'Database connection timed out';
    fields.kind = 'timeout';
  } else if (/^Connection terminated(?: unexpectedly)?$/.test(error?.message ?? '')) {
    fields.error = 'Database connection lost';
  } else if (errorNames.has(error?.name)) fields.kind = error.name;
  if (database && code?.startsWith('23')) {
    if (typeof error.table === 'string' && identifier.test(error.table)) fields.table = error.table;
    if (typeof error.constraint === 'string' && identifier.test(error.constraint)) fields.constraint = error.constraint;
  }
  return fields;
}
