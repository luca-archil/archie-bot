import { randomUUID } from 'node:crypto';

/** Where a live connection was, kept for the next process. @param {string} id  like discord:<app id> */
export function liveSession(db, id) {
  const claim = randomUUID();
  return {
    /** From now on it is this process's. @returns {Promise<object|null>} */
    async load() {
      const { rows } = await db.query(
        `INSERT INTO live_sessions (id, claim) VALUES ($1, $2)
         ON CONFLICT (id) DO UPDATE SET claim = excluded.claim, updated_at = now() RETURNING session`, [id, claim]);
      return rows[0].session;
    },
    /** @returns {Promise<boolean>} false: a newer process has it */
    async save(session) {
      const { rows } = await db.query(
        'UPDATE live_sessions SET session = $3, updated_at = now() WHERE id = $1 AND claim = $2 RETURNING 1', [id, claim, JSON.stringify(session)]);
      return rows.length > 0;
    },
  };
}
