// How many people's machines may run at once. Archie shares its Archil account, so it keeps itself to a number. Nobody's
// machine is stopped to make room: a place comes free when its machine has paused by itself.

// Someone is changing that person's machine, or has and never heard back: it may be starting right now.
const CHANGING = `EXISTS (SELECT 1 FROM user_locks l WHERE l.user_id = machine_slots.user_id
  AND (l.change_until > clock_timestamp() OR l.busy_until > clock_timestamp()))`;
// The count as well: after the number was lowered, places above it may still be in use.
const FREE = `generate_series(1, $1::int) n WHERE NOT EXISTS (SELECT 1 FROM machine_slots WHERE slot = n)
  AND (SELECT count(*) FROM machine_slots) < $1::int`;

/**
 * For every process on one database. Use it with createPgLocks on the same one: a place is only taken back from someone
 * whose machine nobody is changing.
 * @param {{ query: Function }} db
 * @param {{ max: number }} o
 */
export function createPgRoom(db, { max }) {
  if (!Number.isInteger(max) || max < 1) throw new TypeError('max must be a whole number, 1 or more');
  const rows = async (sql, params) => (await db.query(sql, params)).rows;

  async function hold(userId) {
    for (;;) {
      // Theirs already. After the number was lowered it's good only if the others leave room; it still counts, as their machine may run.
      if ((await rows(`UPDATE machine_slots SET taken_at = clock_timestamp() WHERE user_id = $1
        AND (SELECT count(*) FROM machine_slots o WHERE o.user_id <> $1) < $2 RETURNING 1`, [userId, max])).length) return true;
      if ((await rows(`INSERT INTO machine_slots (slot, user_id) SELECT n, $2 FROM ${FREE} ORDER BY n LIMIT 1 ON CONFLICT DO NOTHING RETURNING 1`, [max, userId])).length) return true;
      // Someone else took that one at the same moment. Is there another?
      if (!(await rows(`SELECT 1 FROM ${FREE} LIMIT 1`, [max])).length) return false;
    }
  }

  return {
    /**
     * A place for this person's machine, or the one they have. Ask right before starting it.
     * @param {string} userId
     * @param {(userId: string, sentMs: number|null) => Promise<boolean>} isDown  is that person's machine certainly not
     *   running? sentMs: how long ago a request to make one was sent that was never clearly answered. If it throws, they keep their place.
     * @returns {Promise<boolean>}
     */
    async take(userId, isDown) {
      if (await hold(userId)) return true;
      const others = await rows(`SELECT user_id, taken_at::text AS seen, (extract(epoch FROM clock_timestamp() - create_sent_at) * 1000)::float8 AS sent
        FROM machine_slots WHERE user_id <> $1 AND NOT ${CHANGING}`, [userId]);
      await Promise.all(others.map(async (o) => {
        if (!await isDown(o.user_id, o.sent).catch(() => false)) return;
        // Not if they took it again since we looked.
        await rows(`DELETE FROM machine_slots WHERE user_id = $1 AND taken_at = $2::timestamptz AND NOT ${CHANGING}`, [o.user_id, o.seen]);
      }));
      return hold(userId);
    },

    /**
     * Call right before sending a request to make this person's machine, while nobody else can change it.
     * @returns {Promise<() => Promise<unknown>>}  to call when the answer is clear: refused, or the new machine is on record.
     *   An earlier request that was never answered stays noted, and so does a later one.
     */
    async creating(userId) {
      const [was] = await rows(`UPDATE machine_slots m SET create_sent_at = clock_timestamp(), create_attempt = gen_random_uuid() FROM machine_slots o
        WHERE m.user_id = $1 AND o.user_id = m.user_id RETURNING m.create_attempt AS mine, o.create_sent_at::text AS sent, o.create_attempt AS attempt`, [userId]);
      if (!was) throw new Error('their place was given to someone else meanwhile');
      return () => rows('UPDATE machine_slots SET create_sent_at = $3::timestamptz, create_attempt = $4 WHERE user_id = $1 AND create_attempt = $2', [userId, was.mine, was.sent, was.attempt]);
    },
  };
}
