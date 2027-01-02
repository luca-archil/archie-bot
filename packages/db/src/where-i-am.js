// Where somebody is, for the look-up "Near me" (packages/connectors/src/everyday.js). Only what they shared themselves, by a press on archie's page: one row
// for each person, the latest only, to about 100 m, and not used once a day has passed. The web program alone can read it: it answers that look-up in the relay, and says
// there who it is for. No bot, no other program and no log gets the numbers. Migration 0101 is built from this text, and a test keeps them equal.
import { BOT_TOOLS_ROUTINES, botToolsSql, KEYLESS_81 } from './bot-tools.js';
import { lockAll } from './rule-pass.js';
import { routineGrantsSql } from './runtime.js';

export const WHERE_HOURS = 24;
const rounded = (n) => Math.round(n * 1000) / 1000 + 0; // three decimals: about 100 m. + 0: never -0

/** Migration 0101. The form with a bot's tools in Slack and Discord knows the look-up too. */
export const whereIAmSql = () => `${lockAll(['LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;'])}

-- Where somebody last said they are, rounded. Gone with the account, when they delete it, and after ${WHERE_HOURS} hours.
CREATE TABLE where_i_am (
  user_id   uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  lat       double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon       double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
  shared_at timestamptz NOT NULL DEFAULT now()
);
DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.where_i_am TO archie_web', current_schema());
END
$rights$;
${botToolsSql({ replace: true })}
${routineGrantsSql(BOT_TOOLS_ROUTINES)}`;

/** Undoing it: what was shared is gone. A "Near me" somebody connected stays, as with web pages (0076), and no older version can use it. */
export const whereIAmUndoSql = () => `DROP TABLE where_i_am;
${botToolsSql({ tools: KEYLESS_81, replace: true })}
${routineGrantsSql(BOT_TOOLS_ROUTINES)}`;

const STILL = `shared_at > now() - interval '${WHERE_HOURS} hours'`;

/** For the web program. @param {{ query: Function, transaction: Function }} db */
export function createWhere(db) {
  return {
    /** Takes the place of what was there. claim: is this sign-in still good, in the same transaction. False: nothing was kept. */
    share: (userId, { lat, lon }, { claim } = {}) => {
      if (![[lat, 90], [lon, 180]].every(([n, most]) => typeof n === 'number' && Math.abs(n) <= most)) return Promise.resolve(false); // NaN is no number up to any
      return db.transaction(async (tx) => {
        const { rowCount } = await tx.query(`INSERT INTO where_i_am (user_id, lat, lon) SELECT u.id, $2, $3 FROM users u WHERE u.id = $1 AND u.deleting_at IS NULL
          ON CONFLICT (user_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, shared_at = excluded.shared_at`, [userId, rounded(lat), rounded(lon)]);
        await claim?.(tx);
        return rowCount === 1;
      });
    },
    forget: (userId, { claim } = {}) => db.transaction(async (tx) => {
      await tx.query('DELETE FROM where_i_am WHERE user_id = $1', [userId]);
      await claim?.(tx);
    }),
    /** Since when, for the page: never where. Null: nothing is shared. */
    since: async (userId) => (await db.query(`SELECT shared_at FROM where_i_am WHERE user_id = $1 AND ${STILL}`, [userId])).rows[0]?.shared_at ?? null,
    /** The place itself: for the look-up alone. @returns {Promise<{ lat: number, lon: number }|null>} */
    of: async (userId) => (await db.query(`SELECT lat, lon FROM where_i_am WHERE user_id = $1 AND ${STILL}`, [userId])).rows[0] ?? null,
    /** Takes out what isn't used any more. */
    sweep: async () => { await db.query(`DELETE FROM where_i_am WHERE NOT ${STILL}`); },
  };
}
