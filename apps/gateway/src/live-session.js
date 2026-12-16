import { randomUUID } from 'node:crypto';

/** Where a live connection was, kept for the next process. @param {string} id  like discord:<app id> */
export function liveSession(db, id) {
  const claim = randomUUID();
  return {
    /** From now on it is this process's. @returns {Promise<{ session: object|null, wait: number }>}   wait: how many ms
     *  from now the process before may still be going back to it, at most */
    async load() {
      const { rows } = await db.query(
        `INSERT INTO live_sessions (id, claim) VALUES ($1, $2)
         ON CONFLICT (id) DO UPDATE SET claim = excluded.claim, updated_at = now()
         RETURNING session, resuming_ms AS wait`, [id, claim]);
      return rows[0];
    },
    /** @param {number} [resumingMs]   for how long this process may be going back to it
     *  @returns {Promise<boolean>} false: a newer process has it */
    async save(session, resumingMs = 0) {
      const { rows } = await db.query(
        `UPDATE live_sessions SET session = $3, resuming_ms = $4, updated_at = now()
         WHERE id = $1 AND claim = $2 RETURNING 1`, [id, claim, JSON.stringify(session), Math.ceil(resumingMs)]);
      return rows.length > 0;
    },
  };
}
