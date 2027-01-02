// Where somebody is, for the look-up "Near me" (packages/connectors/src/everyday.js). Only what they shared themselves, by a press on archie's page: one row
// for each person, the latest only, to about 100 m. They press once; from then on the page brings it up to date whenever it is open in a browser that allows it, and it stays
// until they delete it. The web program alone can read it: it answers that look-up in the relay, and says
// there who it is for. No bot, no other program and no log gets the numbers. Migration 0101 is built from this text, and a test keeps them equal.
import { BOT_TOOLS_ROUTINES, botToolsSql, KEYLESS_81 } from './bot-tools.js';
import { lockAll } from './rule-pass.js';
import { routineGrantsSql } from './runtime.js';

/** How long one counts that was shared before 0104, when the page promised to forget it after a day. None of those are made any more. */
export const WHERE_HOURS = 24;
const rounded = (n) => Math.round(n * 1000) / 1000 + 0; // three decimals: about 100 m. + 0: never -0
const onEarth = (lat, lon) => [[lat, 90], [lon, 180]].every(([n, most]) => typeof n === 'number' && Math.abs(n) <= most); // NaN is no number up to any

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

/** Migration 0104. Those shared before it were promised to be forgotten after a day and not to be followed: they keep that, until their person presses again. */
export const whereStaysSql = () => `-- stays: shared to be kept until its person deletes it, and brought up to date by the page.
ALTER TABLE where_i_am ADD COLUMN stays boolean NOT NULL DEFAULT false;
`;
export const whereStaysUndoSql = () => `ALTER TABLE where_i_am DROP COLUMN stays;
`;

/** Does it still count? The look-up reads the place itself with the same words, together with whether it may (packages/connectors: grants.near). @param {string} w  the table's name there */
export const whereStill = (w = 'where_i_am') => `(${w}.stays OR ${w}.shared_at > now() - interval '${WHERE_HOURS} hours')`;

/** For the web program. @param {{ query: Function, transaction: Function }} db */
export function createWhere(db) {
  return {
    /** Takes the place of what was there. claim: is this sign-in still good, in the same transaction. False: nothing was kept. */
    share: (userId, { lat, lon }, { claim } = {}) => {
      if (!onEarth(lat, lon)) return Promise.resolve(false);
      return db.transaction(async (tx) => {
        const { rowCount } = await tx.query(`INSERT INTO where_i_am (user_id, lat, lon, stays) SELECT u.id, $2, $3, true FROM users u WHERE u.id = $1 AND u.deleting_at IS NULL
          ON CONFLICT (user_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, shared_at = excluded.shared_at, stays = true`, [userId, rounded(lat), rounded(lon)]);
        await claim?.(tx);
        return rowCount === 1;
      });
    },
    /** The page looked again by itself. Only for what is still shared to stay: never brings back what was deleted meanwhile. The time it has now, or null: nothing was kept. */
    again: (userId, { lat, lon }, { claim } = {}) => {
      if (!onEarth(lat, lon)) return Promise.resolve(null);
      return db.transaction(async (tx) => {
        const { rows: [r] } = await tx.query(`UPDATE where_i_am w SET lat = $2, lon = $3, shared_at = now() FROM users u
          WHERE w.user_id = $1 AND w.stays AND u.id = w.user_id AND u.deleting_at IS NULL RETURNING w.shared_at`, [userId, rounded(lat), rounded(lon)]);
        await claim?.(tx);
        return r?.shared_at ?? null;
      });
    },
    forget: (userId, { claim } = {}) => db.transaction(async (tx) => {
      await tx.query('DELETE FROM where_i_am WHERE user_id = $1', [userId]);
      await claim?.(tx);
    }),
    /** For the page: since when, and whether it brings it up to date by itself. Never where. Nulls: nothing is shared. */
    since: async (userId) => {
      const { rows: [r] } = await db.query(`SELECT shared_at, stays FROM where_i_am WHERE user_id = $1 AND ${whereStill()}`, [userId]);
      return { at: r?.shared_at ?? null, stays: r?.stays === true };
    },
    /** Takes out what isn't used any more. */
    sweep: async () => { await db.query(`DELETE FROM where_i_am WHERE NOT ${whereStill()}`); },
  };
}
