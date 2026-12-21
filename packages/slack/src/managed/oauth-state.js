// One-use state for the install callback. Only a hash is stored; a state is spent by one DELETE ... RETURNING in the database,
// so with two callers at once exactly one gets the child and the other is told the code was replayed.
import { createHash, randomBytes } from 'node:crypto';

const hash = (state) => createHash('sha256').update(String(state)).digest('hex');
export const STATE_TTL_SECONDS = 600;

/** The `reason` of a refused state: 'replayed_code' or 'expired_state'. */
export class StateError extends Error {
  constructor(reason) { super(`install state refused: ${reason}`); this.name = 'StateError'; this.reason = reason; }
}

/** @param {{ db: { query: Function }, childId: string, ttlSeconds?: number }} o  @returns {Promise<string>} the state to put in the install link */
export async function issueState({ db, childId, ttlSeconds = STATE_TTL_SECONDS }) {
  const state = randomBytes(32).toString('base64url');
  await db.query('SELECT slack_managed_issue_state($1, $2, $3)', [childId, hash(state), ttlSeconds]);
  return state;
}

/** @returns {Promise<{ childId: string }>} throws StateError */
export async function consumeState({ db, state }) {
  if (typeof state !== 'string' || state.length < 16 || state.length > 128) throw new StateError('replayed_code');
  try {
    const { rows } = await db.query('SELECT slack_managed_consume_state($1) AS child', [hash(state)]);
    if (!rows[0].child) throw new StateError('expired_state'); // ran out, or the child is no longer allowed to install
    return { childId: rows[0].child };
  } catch (e) {
    const reason = /expired_state/.test(e.message) ? 'expired_state' : /replayed_code/.test(e.message) ? 'replayed_code' : null;
    if (reason) throw new StateError(reason);
    throw e;
  }
}
