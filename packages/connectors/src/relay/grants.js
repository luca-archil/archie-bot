// The credential a bot's run has for one tool: short-lived, for exactly this owner, bot, run and tool as it was when it was
// made (its vault entry and address). Only a hash is kept. It is good only while all of that still holds: the check below
// looks at the live rows every time, so ending the run, taking the tool away from the bot, disconnecting it, signing in again
// or deleting the bot or the account ends it at once.
import { createHash, randomBytes } from 'node:crypto';

export const GRANT_MS = 45 * 60_000; // a run ends at 40 minutes at the latest (provision/clock.js), waits for cards included; the grant dies with its run, claim and lease long before that in practice
const hash = (token) => createHash('sha256').update(token).digest('hex');
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** @param {{ db: { query: Function } }} o */
/**
 * @param {{ db: { query: Function }, ttlMs?: number, eligible?: (userId: string) => Promise<boolean> }} o
 *   eligible: is this person still on the list of people archie serves AND on the list for connected tools? Asked at every mint and every
 *   check, so someone taken off either list loses what their bots hold at once, even with the bot's access in place. Without it: everyone.
 */
/**
 * "This person still has an identity on every one of these lists", as SQL, so it is decided in the same statement as the rest.
 * Each list is an array of 'surface:external id' (the same entries allowList() takes). Parameters from `first` on, one per list.
 * IN_DATABASE instead of lists: the database's own list (people_may, migration 0029), general and tools. It locks out changes to
 * that list until the statement is over, so a removal comes before what the statement lets through or after it. No parameters.
 */
export const IN_DATABASE = 'database';
export const listedSql = (user, first, lists) => (lists === IN_DATABASE ? ['false', 'true'].map((tools) => `people_may(li.surface || ':' || li.external_user_id, ${tools})`)
  : lists.map((_, n) => `li.surface || ':' || li.external_user_id = ANY($${first + n}::text[])`))
  .map((on) => ` AND EXISTS (SELECT 1 FROM identities li WHERE li.user_id = ${user} AND ${on})`).join('');
export const listParams = (lists) => (lists === IN_DATABASE ? [] : lists);

export function createGrants({ db, ttlMs = GRANT_MS, eligible = async () => true, lists = [] }) {
  return {
    /**
     * Every tool this bot may use, for one run under the claim the worker holds: one grant each, tokens returned only here.
     * A tool the bot may no longer use, or a run that is not running under that claim and lease, gives nothing.
     * @returns {Promise<{ connectionId: string, token: string, id: string }[]>}
     */
    async mintForRun({ userId, botId, runId, claimId }) {
      if (!await eligible(userId)) return [];
      const { rows } = await db.query(`SELECT bc.connection_id FROM bot_connections bc JOIN connections c ON c.id = bc.connection_id AND c.user_id = bc.user_id
        WHERE bc.bot_id = $1 AND bc.user_id = $2 AND c.provider LIKE 'mcp:%' AND c.status = 'active' AND c.taken_off_at IS NULL ORDER BY c.created_at, c.id`, [botId, userId]);
      const out = [];
      for (const { connection_id: connectionId } of rows) {
        const g = await this.mint({ userId, botId, runId, connectionId, claimId });
        if (g) out.push({ connectionId, ...g });
      }
      return out;
    },

    /** For the worker, for the run it holds the claim of: a grant for this run and tool. Null if the run is not running under that claim and lease, or the bot may not use the tool. */
    async mint({ userId, botId, runId, connectionId, claimId }) {
      if (!await eligible(userId)) return null;
      const token = randomBytes(32).toString('base64url');
      let rows;
      try { ({ rows } = await db.query('SELECT mint_relay_grant($1, $2, $3, $4, $5, $6, $7) AS id', [hash(token), userId, botId, runId, connectionId, claimId, ttlMs])); } catch (err) {
        if (err.code === '23505' || err.code === '22P02') return null; // another grant for this run and tool was made at the same moment (that one stands), or not an id
        throw err;
      }
      return rows[0]?.id ? { token, id: rows[0].id } : null;
    },

    /** @returns {Promise<{ grantId: string, userId: string, botId: string, runId: string, connection: object }|null>} null for every reason alike */
    async check(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null;
      const { rows: [r] } = await db.query(`SELECT g.id AS grant_id, g.user_id, g.bot_id, g.run_id, g.access_gen, c.conn_gen, c.id, c.name, c.url, c.host, c.auth, c.secret_ref, c.expires_at
        FROM relay_grants g
          JOIN runs r ON r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > now()
          JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
          JOIN users u ON u.id = g.user_id AND u.deleting_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
          JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL
            AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
        WHERE g.token_hash = $1 AND g.revoked_at IS NULL AND g.expires_at > now()`, [hash(token)]);
      if (!r || !await eligible(r.user_id)) return null;
      return { grantId: r.grant_id, userId: r.user_id, botId: r.bot_id, runId: r.run_id, accessGen: r.access_gen,
        connection: { id: r.id, conn_gen: r.conn_gen, name: r.name, url: r.url, host: r.host, auth: r.auth, secret_ref: r.secret_ref, expires_at: r.expires_at } };
    },

    /** Of these grants, the ones that would still pass check: for the relay to let go of sessions whose run has ended. */
    async liveIds(ids) {
      if (!ids.length) return [];
      const { rows } = await db.query(`SELECT g.id, g.user_id FROM relay_grants g
          JOIN runs r ON r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > now()
          JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
          JOIN users u ON u.id = g.user_id AND u.deleting_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
          JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL
            AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
        WHERE g.id = ANY($1::uuid[]) AND g.revoked_at IS NULL AND g.expires_at > now()`, [ids]);
      const who = new Map();
      const out = [];
      for (const r of rows) {
        if (!who.has(r.user_id)) who.set(r.user_id, await eligible(r.user_id));
        if (who.get(r.user_id)) out.push(r.id);
      }
      return out;
    },
    /**
     * May our own session at the tool still be closed with the person's credential? Separate from the grant (a run that has ended
     * has no live grant, and its session should still be let go), but only for the exact connection as it was when the session
     * was opened: same owner, same bot access generation, same credentials and address, still active, owner not leaving.
     * After anything else the session is simply forgotten here and nothing is sent.
     */
    async canClose({ userId, botId, accessGen, connection }) {
      if (!connection?.id || !userId || !botId) return false;
      const { rows } = await db.query(`SELECT 1 FROM connections c
          JOIN users u ON u.id = c.user_id AND u.deleting_at IS NULL
          JOIN bots b ON b.id = $2 AND b.user_id = c.user_id AND b.deleted_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = b.id AND bc.connection_id = c.id AND bc.user_id = c.user_id AND bc.access_gen = $3
        WHERE c.id = $4 AND c.user_id = $1 AND c.status = 'active' AND c.taken_off_at IS NULL AND c.conn_gen = $5
          AND c.secret_ref IS NOT DISTINCT FROM $6 AND c.url = $7${listedSql('c.user_id', 8, lists)}`, [userId, botId, accessGen, connection.id, connection.conn_gen, connection.secret_ref, connection.url, ...listParams(lists)]);
      return rows.length > 0 && (lists.length > 0 || await eligible(userId)); // with the lists, the identities were looked at in that same statement
    },
    /** claimId: only those made under that claim. A worker that lost the run must not end what the next one was given. */
    async revokeRun(runId, claimId = null) { await db.query('UPDATE relay_grants SET revoked_at = now() WHERE run_id = $1 AND ($2::uuid IS NULL OR claim_id = $2) AND revoked_at IS NULL', [runId, claimId]); },
    /** Old rows go. */
    async sweep() { await db.query("DELETE FROM relay_grants WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day'"); },
  };
}
