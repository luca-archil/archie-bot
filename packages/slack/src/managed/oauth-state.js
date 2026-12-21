// One-use state for the install callback. Only a hash is stored. The state is issued for ONE approved request_install (so two approvals
// for the same child are never interchangeable), and it is spent, the approval checked and the checkpoint written in one database
// transaction before any code is exchanged. With two callers at once exactly one gets through.
import { createHash, randomBytes } from 'node:crypto';

const hash = (state) => createHash('sha256').update(String(state)).digest('hex');
export const STATE_TTL_SECONDS = 600;

/** The `reason` of a refused state: replayed_code, expired_state, wrong_app, not_approved or wrong_manifest. */
export class StateError extends Error {
  constructor(reason) { super(`install state refused: ${reason}`); this.name = 'StateError'; this.reason = reason; }
}

/** @param {{ db: { query: Function }, childId: string, approvalId: string, ttlSeconds?: number }} o  @returns {Promise<string>} the state to put in the install link */
export async function issueState({ db, childId, approvalId, ttlSeconds = STATE_TTL_SECONDS }) {
  const state = randomBytes(32).toString('base64url');
  await db.query('SELECT slack_managed_issue_state($1, $2, $3, $4)', [childId, hash(state), ttlSeconds, approvalId]);
  return state;
}

/** Spends the state and writes the checkpoint of the approval it was issued for. @returns {Promise<{ begin: string, approvalId: string }>} throws StateError */
export async function beginInstall({ db, state, childId, environment, workspaceId, managerAppId }) {
  if (![environment, workspaceId, managerAppId].every((v) => typeof v === 'string' && v)) throw new StateError('not_approved');
  if (typeof state !== 'string' || state.length < 16 || state.length > 128) throw new StateError('replayed_code');
  try {
    const { rows } = await db.query('SELECT slack_managed_begin_install($1, $2, $3, $4, $5) AS r', [hash(state), childId, environment, workspaceId, managerAppId]);
    const r = rows[0].r;
    if (r?.begin) return { begin: r.begin, approvalId: r.approval };
    throw new StateError(typeof r?.reason === 'string' ? r.reason : 'not_approved');
  } catch (e) {
    if (e instanceof StateError) throw e;
    if (/replayed_code/.test(e.message)) throw new StateError('replayed_code');
    throw e;
  }
}
