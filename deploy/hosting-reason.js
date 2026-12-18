// Coded reasons for a refused or incomplete hosting operation. The CLI prints only a code from this fixed list,
// an HTTP status and an Archil error code from a fixed list: never a message, an address, an ID or a secret.
export const REASONS = Object.freeze([
  'RECORD_MISMATCH', // a recorded resource no longer matches what was recorded at creation
  'PENDING_OPERATION', // the record holds an incomplete operation that must be resolved first
  'INSTALL_FIELDS', // the install request carries a field the guard does not check
  'INSTALL_SETTINGS', // slot, launch command, port, auth mode or stop settings differ from the plan
  'IMAGE_CHECK', // the recorded image could not be read, or is not ready, or its source or marker differ
  'HEALTH_ENV_KEY', // an Archil variable or the operator key in a health-only service
  'HEALTH_ENV_NAMES', // a variable a health-only service may not hold
  'HEALTH_ENV_FILES', // the vault, log or backup path differs from the planned one
  'HEALTH_ENV_DATABASE_URL', // the database address differs from a fresh read of the recorded database
  'DATABASE_CHECK', // the recorded database could not be read or no longer matches
  'OWNER_DISK_CHECK', // the disk that owns the service could not be read or no longer matches
  'RESOURCE_NAME_IN_USE', // a disk or database with a planned name exists outside the record
  'SERVICE_LIST', // the owner disk's services could not be listed
  'SERVICE_NAME_IN_USE', // a service with the planned name already exists
  'MOUNTS', // the request names mounts: only Archil's documented default (the owning disk at /mnt/archil) is sent
  'INSTALL_REFUSED', // Archil refused or did not confirm the install request
  'INSTALL_RESULT', // Archil's answer to the install does not identify the planned service
  'PENDING_SLOT', // nothing to clear: the record holds no pending service, or it was already recorded
  'SERVICE_EXISTS', // the pending service exists on the owner disk, so the marker stays
  'ADOPT_TOO_RECENT', // adopt runs only an hour or more after the last creation in the sealed record
  'REQUEST_SENT', // the install request may have left: no listing can prove Archil won't still make the service
  'SECRETS', // the typed live secrets are missing, malformed, reused or the operator key, or the settings aren't live
  'SECRETS_UPDATE', // Archil refused or did not answer the secrets update; only its status and known code are kept
  'BACKUP_KEY', // update or restore without a valid backup key (backupKey, or a test's ARCHIE_VAULT_KEY) to seal or open the database dump
]);

// Archil's documented error codes (docs.archil.com API reference) and the usual HTTP ones.
const ARCHIL_CODES = new Set([
  'bad_request', 'unauthorized', 'forbidden', 'not_found', 'conflict', 'already_exists', 'validation_error',
  'unprocessable_entity', 'rate_limited', 'quota_exceeded', 'no_capacity', 'not_enabled', 'timeout',
  'internal_server_error', 'service_unavailable',
]);

export class HostingRefusal extends Error {
  constructor(reason, options = {}, message = 'Archil resource does not match its creation record') {
    super(message, options);
    this.reason = REASONS.includes(reason) ? reason : 'RECORD_MISMATCH';
  }
}

/** Keeps the reason of an earlier refusal; otherwise names the step that failed. The message stays the same. */
export function refusal(reason, error) {
  if (error instanceof HostingRefusal && error.reason !== 'RECORD_MISMATCH') return error;
  return new HostingRefusal(reason, { cause: error }, typeof error?.message === 'string' ? error.message : undefined);
}

/** One line for the operator: a code from REASONS, and for an Archil answer its status and known code. */
export function describeFailure(error) {
  const reason = error instanceof HostingRefusal ? (REASONS.includes(error.reason) ? error.reason : 'RECORD_MISMATCH') : 'UNCODED';
  const answer = error instanceof HostingRefusal ? error.cause : error;
  const status = Number.isInteger(answer?.status) && answer.status >= 400 && answer.status <= 599 ? answer.status : null;
  const code = typeof answer?.code === 'string' && ARCHIL_CODES.has(answer.code.toLowerCase()) ? answer.code.toLowerCase() : null;
  return `Reason: ${reason}${status ? ` (HTTP ${status}${code ? `, ${code}` : ''})` : ''}`;
}
