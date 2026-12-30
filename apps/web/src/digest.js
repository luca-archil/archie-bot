// The morning digest as its person sets it: when, where and from which bots. The worker does the rest (apps/worker/src/digest.js, steps/digest.js).
import { zoneOf } from '@archie/triggers';
import { Refused } from './onboarding.js';

/** @param {object} db */
export function digestSettings(db) {
  return {
    /** What was last chosen, also while it is off, or null. zone: whose clock its time is on. bots: those that are still there. */
    digest: async (userId) => (await db.query(`SELECT d.enabled AS "on", d.minute, d.weekdays, d.surface, coalesce(u.time_zone, d.time_zone) AS zone,
        ARRAY(SELECT x.bot_id::text FROM digest_bots x JOIN bots b ON b.id = x.bot_id WHERE x.user_id = d.user_id AND b.deleted_at IS NULL ORDER BY b.created_at, b.id) AS bots
      FROM digests d JOIN users u ON u.id = d.user_id WHERE d.user_id = $1`, [userId])).rows[0] ?? null,

    /**
     * minute: after midnight. surface: one of the person's own chats. zone: the browser's, for somebody who hasn't told archie theirs. Switched off, what waits is
     * sent at once. Throws Refused: bad_field, no_digest_bot, no_such_bot.
     */
    async setDigest(userId, { on, minute, weekdays, surface, bots, zone: name }, { claim } = {}) {
      const zone = zoneOf(name);
      if (typeof on !== 'boolean' || typeof weekdays !== 'boolean' || !Number.isInteger(minute) || minute < 1 || minute > 1439 || !zone || typeof surface !== 'string') throw new Refused('bad_field');
      if (!Array.isArray(bots) || bots.length > 100 || bots.some((b) => typeof b !== 'string')) throw new Refused('no_such_bot');
      const chosen = [...new Set(bots)];
      if (on && !chosen.length) throw new Refused('no_digest_bot');
      await db.transaction(async (tx) => {
        const { rowCount } = await tx.query(`INSERT INTO digests (user_id, enabled, minute, weekdays, surface, time_zone)
            SELECT u.id, $2, $3, $4, $5, $6 FROM users u WHERE u.id = $1 AND EXISTS (SELECT 1 FROM identities i WHERE i.user_id = u.id AND i.surface = $5 AND i.surface <> 'web')
          ON CONFLICT (user_id) DO UPDATE SET enabled = excluded.enabled, minute = excluded.minute, weekdays = excluded.weekdays, surface = excluded.surface, time_zone = excluded.time_zone`,
        [userId, on, minute, weekdays, surface, zone]);
        if (!rowCount) throw new Refused('bad_field');
        await tx.query('DELETE FROM digest_bots WHERE user_id = $1', [userId]);
        const { rowCount: found } = await tx.query(`INSERT INTO digest_bots (bot_id, user_id)
          SELECT id, user_id FROM bots WHERE user_id = $1 AND id::text = ANY($2) AND deleted_at IS NULL AND ready_at IS NOT NULL`, [userId, chosen]);
        if (found !== chosen.length) throw new Refused('no_such_bot');
        await claim?.(tx);
      });
    },
  };
}
