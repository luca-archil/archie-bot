// The credential a bot's run has for one tool: short-lived, for exactly this owner, bot, run and tool as it was when it was
// made (its vault entry and address). Only a hash is kept. It is good only while all of that still holds: the check below
// looks at the live rows every time, so ending the run, taking the tool away from the bot, disconnecting it, signing in again
// or deleting the bot or the account ends it at once.
import { createHash, randomBytes } from 'node:crypto';

export const GRANT_MS = 15 * 60_000; // a run lasts up to 10 minutes
const hash = (token) => createHash('sha256').update(token).digest('hex');
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** @param {{ db: { query: Function } }} o */
export function createGrants({ db, ttlMs = GRANT_MS }) {
  return {
    /** For the provisioner: a grant for this run and tool. Null if the run isn't running, or the bot may not use the tool. */
    async mint({ userId, botId, runId, connectionId }) {
      const token = randomBytes(32).toString('base64url');
      const make = () => db.query(`INSERT INTO relay_grants (token_hash, user_id, bot_id, run_id, connection_id, secret_ref, url, expires_at)
        SELECT $1, r.user_id, r.bot_id, r.id, c.id, c.secret_ref, c.url, now() + $6 * interval '1 millisecond'
        FROM runs r
          JOIN bots b ON b.id = r.bot_id AND b.user_id = r.user_id AND b.deleted_at IS NULL
          JOIN users u ON u.id = r.user_id AND u.deleting_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = r.bot_id AND bc.user_id = r.user_id
          JOIN connections c ON c.id = bc.connection_id AND c.user_id = r.user_id AND c.provider LIKE 'mcp:%' AND c.status = 'active' AND c.taken_off_at IS NULL
        WHERE r.id = $2 AND r.user_id = $3 AND r.bot_id = $4 AND r.status = 'running' AND c.id = $5 RETURNING id`, [hash(token), runId, userId, botId, connectionId, ttlMs]);
      await db.query('UPDATE relay_grants SET revoked_at = now() WHERE run_id = $1 AND connection_id = $2 AND revoked_at IS NULL', [runId, connectionId]);
      let rows;
      try { ({ rows } = await make()); } catch (err) {
        if (err.code === '23505') return null; // another grant for this run and tool was made at the same moment: that one stands
        throw err;
      }
      return rows[0] ? { token, id: rows[0].id } : null;
    },

    /** @returns {Promise<{ grantId: string, userId: string, botId: string, runId: string, connection: object }|null>} null for every reason alike */
    async check(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null;
      const { rows: [r] } = await db.query(`SELECT g.id AS grant_id, g.user_id, g.bot_id, g.run_id, c.id, c.name, c.url, c.host, c.auth, c.secret_ref, c.expires_at
        FROM relay_grants g
          JOIN runs r ON r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running'
          JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
          JOIN users u ON u.id = g.user_id AND u.deleting_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id
          JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL
            AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url
        WHERE g.token_hash = $1 AND g.revoked_at IS NULL AND g.expires_at > now()`, [hash(token)]);
      if (!r) return null;
      return { grantId: r.grant_id, userId: r.user_id, botId: r.bot_id, runId: r.run_id,
        connection: { id: r.id, name: r.name, url: r.url, host: r.host, auth: r.auth, secret_ref: r.secret_ref, expires_at: r.expires_at } };
    },

    async revokeRun(runId) { await db.query('UPDATE relay_grants SET revoked_at = now() WHERE run_id = $1 AND revoked_at IS NULL', [runId]); },
    /** Old rows go. */
    async sweep() { await db.query("DELETE FROM relay_grants WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day'"); },
  };
}
