// Coded reasons for a refused or incomplete hosting operation. The CLI prints only a code from this fixed list,
// an HTTP status and an Archil error code from a fixed list: never a message, an address, an ID or a secret.
export const REASONS = Object.freeze([
  'RECORD_MISMATCH', // a recorded resource no longer matches what was recorded at creation
  'PENDING_OPERATION', // the record holds an incomplete operation that must be resolved first
  'INSTALL_FIELDS', // the install request carries a field the guard does not check
  'RELEASE_SETTINGS', // the release's settings file is missing or not valid
  'RELEASE_SETTINGS_MISMATCH', // a private plain setting differs from the release's file
  'RELEASE_SETTINGS_OLD', // the release's settings file has a lower revision than the one the record accepted
  'RELEASE_SETTINGS_CHANGED', // the same revision as the record's but a different file
  'SETTINGS_MISMATCH', // the selected or started image carries or read a different release file than the plan's
  'IMAGE_LABEL', // the registry could not give the image's release settings label
  'LOGIN_FLOOR', // the image to go back to is not the one recorded with a database login per program, or a first switch asks for more than that
  'READS_FLOOR', // the image to go back to is not the one recorded as reading the gateway's tables by name
  'PEOPLE_FLOOR', // the image to go back to is not the one recorded as going by the list of people in the database
  'PEOPLE_MISSING', // the selected image does not say that it goes by the list of people in the database
  'PEOPLE_LAUNCH', // a start whose command does not say what the record says about the list of people
  'PEOPLE_OWNER', // the settings don't name the owner, workspace and app that the list of people is recorded with, or name none that is whole; a recorded list keeps its owner
  'READS_MISSING', // the selected image does not say that its gateway reads only named tables and columns
  'LOGINS_MISSING', // the selected or started image does not give each program its own database login
  'DISCORD_KEY_PRESENT', // the new image found ARCHIE_DISCORD_KEY in its environment and stopped before it did anything. An older image that would take the key is not started: discord-key-remove comes next
  'DISCORD_KEY_UNKNOWN', // the update failed and the new image never said whether it has that key, so an older image that would take it is not started either
  'RETURN_MIGRATED', // release-1-return: release 1 runs again, but the stopped image had migrated the database. The record is finished; release 1 can't end accounts until a newer release is live
  'RETURN_UNFENCED', // release-1-return: release 1 runs again on the database as it was, but the lock is not known to have held throughout: read the migrations again
  'RETURN_EVIDENCE', // release-1-return: the day log or the backup marker does not show that the stopped image never got past its disk step, or the service was written after that update. Nothing was sent
  'DISCORD_KEY_EARLY', // the Discord key's step on a release that was not accepted without it, has own apps off, or has no named-read record
  'ISOLATION_PASS', // the running start, or what its database logins can do, is not proven (or is not the one the record's pass was given to). Nothing was sent
  'DISCORD_KEY_UNCONFIRMED', // the Discord key was sent, and no new start has proven that it has it and is still apart: only forward from here
  'OWN_APP_ROWS', // the database already has rows of an own Discord app, though the record never had the key put in
  'DISCORD_KEYS_FILE', // the data disk already has a Discord token file, though the record never had the key put in
  'LOGINS_UNUSED', // the started image's web or worker is not seen using its own database login
  'SWITCH_INTERRUPTED', // an earlier run stopped in the middle of a first switch, so it was taken back
  'LOGINS_UNCLEAR', // the database holds a launch login that this switch cannot account for, so none was touched
  'FALLBACK_INCOMPLETE', // the logins of an earlier failed switch are not confirmed ended, so no new one may start
  'REHEARSAL', // rehearseFailure outside a test's first switch to a database login per program
  'REHEARSED_FAILURE', // a rehearsal rejected its healthy candidate, as its settings asked
  'ROLLBACK_FLOOR', // the image a failed update would restore is from before the settings loader, after a loader release
  'HEALTH_ENV_SETTINGS', // a health-only environment's rehearsal marker does not match its mode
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
  'SECRETS_FILE', // the running start does not take a secrets file, or the file it uses is missing from the data disk or changed there. Nothing was started
  'SECRETS_LABEL', // a secrets file is in use, and the image does not say that it knows one: it would run on older values
  'SECRET_RETURNED', // no start used the new secrets file in time, so archie was started again as it was before
  'PEOPLE_UNCLEAR', // the same as SECRET_UNCLEAR, for the start that switches the list of people on
  'SECRET_UNCLEAR', // it is not known whether Archil has a change of the secrets file, so nothing else is sent until the service shows it or clear-pending gives it up
  'BACKUP_KEY', // update, restore or copy-backups without a valid backup key (backupKey, or a test's ARCHIE_VAULT_KEY) to seal or open the database dump
  // The update's backup and migrate steps, each on its own, so a failure says where it stopped (04984d99).
  'DB_CONNECT', // the operator's machine could not open a database connection
  'BACKUP_VAULT_READ', // the vault file could not be read from the data disk, or opens with another key than the settings'
  'BACKUP_SNAPSHOT', // the read-only snapshot transaction for the dump failed
  'BACKUP_CREDENTIALS', // an active connection's key is not in the vault file, so the pair would not restore
  'PG_DUMP', // pg_dump did not complete
  'BACKUP_VAULT_CHANGED', // the vault file changed while the dump was taken
  'BACKUP_WRITE', // the sealed dump, vault copy or completion mark could not be written to the backups disk
  'BACKUP_EXPIRE', // old backups could not be listed or deleted, or no release copy that restore takes is there, so nothing was
  'BACKUP_COPY', // a backup on the data disk is not whole, was replaced while it was read, or its copy on the backups disk is not the same
  'BACKUP_UNVERIFIED', // restore of a copy that the launcher did not vouch for: it may hold anything a program on archie wrote
  'MIGRATE', // the migrations did not complete
  // Where an update stopped before it rolled back (release 157db070 failed as UNCODED).
  'UPDATE_APP', // Archil refused or did not finish switching the app to the new image
  'READY_TIMEOUT', // the new image never answered its health check within the window
  'ADDRESS', // the app's address changed during the update
  'MARKER_MISSING', // the new image's pre-migration marker is not on the data disk
  'MARKER_INVALID', // the marker belongs to another release or cannot be read as one
  'MARKER_NO_DUMP', // migrations were pending and the marker shows no dump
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

/** The daily release stops (daily-release.js, daily-check.js). Its message is a sentence of ours, made to be shown: no address, no secret. */
export class ReleaseStop extends Error {}

/** Keeps the reason of an earlier refusal; otherwise names the step that failed. The message stays the same. */
export function refusal(reason, error) {
  if (error instanceof HostingRefusal && error.reason !== 'RECORD_MISMATCH') return error;
  return new HostingRefusal(reason, { cause: error }, typeof error?.message === 'string' ? error.message : undefined);
}

// Safe details, from fixed lists only: never a message, an address or SQL. Network and TLS errors from Node,
// a Postgres SQLSTATE, a tool's exit code and the class of its stderr (pg-tools.js), or a label for the few plain
// errors node-postgres throws while connecting.
const NODE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ENOENT',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);
export const TOOL_NAMES = Object.freeze(['pg_dump', 'pg_restore', 'psql']);
export const TOOL_CLASSES = Object.freeze(['missing', 'library', 'version-mismatch', 'root-certificate', 'client-cert', 'hostname', 'cert-verify', 'alpn', 'protocol', 'handshake', 'tls', 'auth', 'connect',
  'snapshot', 'permission', 'other']);
/** In what a program's login can differ from its layout (live-rights.js). */
export const RIGHTS_PARTS = Object.freeze(['login', 'member', 'owner', 'table', 'column', 'sequence', 'schema', 'database', 'routine', 'system', 'parameter']);
const CLIENT_MESSAGES = [
  ['connect-timeout', /connection timeout/i],
  ['no-tls', /does not support SSL/i],
  ['terminated', /Connection terminated/i],
];

/** A short detail from fixed lists for the first error in the cause chain that has one, or null. */
export function failureDetail(error) {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 8; e = e.cause, depth++) {
    if (TOOL_NAMES.includes(e.toolName) && TOOL_CLASSES.includes(e.toolClass)) {
      // Major versions only, when a version check knew both (pre-migration-backup.js): "pg_dump 17, server 18, version-mismatch".
      const major = (n) => Number.isInteger(n) && n > 0 && n < 1000;
      const majors = major(e.clientMajor) && major(e.serverMajor) ? ` ${e.clientMajor}, server ${e.serverMajor}` : '';
      return `${e.toolName}${majors}${Number.isInteger(e.toolExit) ? ` exit ${e.toolExit}` : ''}, ${e.toolClass}`;
    }
    // Which program's login can do something else than its layout says, and in what part (live-rights.js).
    if (e.code === 'RIGHTS_DIFFER' && ['gateway', 'web', 'worker'].includes(e.service) && RIGHTS_PARTS.includes(e.part)) return `${e.service} ${e.part}`;
    if (typeof e.code === 'string' && NODE_CODES.has(e.code)) return e.code;
    if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && typeof e.severity === 'string') return `SQLSTATE ${e.code}`;
    if (!(e instanceof HostingRefusal) && typeof e.message === 'string') {
      const label = CLIENT_MESSAGES.find(([, pattern]) => pattern.test(e.message));
      if (label) return label[0];
    }
  }
  return null;
}

/**
 * What became of the database logins of a failed first switch (archil.js update): the last line the operator reads, or null.
 * Resource ids, as the plan shows them, and codes only.
 */
export function describeFallback(error) {
  const f = error?.fallback;
  if (!f) return null;
  const id = (value) => (/^[A-Za-z0-9_-]{1,200}$/.test(String(value)) ? value : 'unknown');
  const where = `deployment ${id(f.deployment)}, database ${id(f.database)}, image ${id(f.image)}, attempt ${id(f.attempt)}`;
  // Two outcomes, said apart: the logins, and the old image (untouched when only the logins of an earlier switch were being ended).
  const logins = f.complete ? `${id(f.ended)} logins ended, 0 can sign in, 0 sessions${f.lateStart ? `, late start ${id(f.lateStart)}` : ''}` : `logins not confirmed ended (${id(f.reason)})`;
  const old = { true: 'old image healthy', false: 'OLD IMAGE NOT CONFIRMED HEALTHY' }[f.restored] ?? 'old image not touched';
  return `${f.complete && f.restored !== false ? 'fallback complete' : 'FALLBACK INCOMPLETE'}: ${logins}; ${old}. ${where}`;
}

/** One line for the operator: a code from REASONS, and for an Archil answer its status and known code. */
export function describeFailure(error) {
  const reason = error instanceof HostingRefusal ? (REASONS.includes(error.reason) ? error.reason : 'RECORD_MISMATCH') : 'UNCODED';
  const answer = error instanceof HostingRefusal ? error.cause : error;
  const status = Number.isInteger(answer?.status) && answer.status >= 400 && answer.status <= 599 ? answer.status : null;
  const code = typeof answer?.code === 'string' && ARCHIL_CODES.has(answer.code.toLowerCase()) ? answer.code.toLowerCase() : null;
  const detail = status ? null : failureDetail(error);
  return `Reason: ${reason}${status ? ` (HTTP ${status}${code ? `, ${code}` : ''})` : ''}${detail ? ` (${detail})` : ''}`;
}
