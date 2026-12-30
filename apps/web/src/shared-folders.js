// Folders several of a person's bots work in: the person makes and deletes them and says which bots are in one. A run gets its bot's when it
// starts (packages/provision/src/shared-folders.js), so a change here counts from the next one.
import { FOLDER_NAME } from '@archie/provision';
import { Refused } from './onboarding.js';

export const MAX_FOLDERS = 5;

/**
 * @param {object} o
 * @param {object} o.db
 * @param {object|null} o.provisioner
 * @param {(userId: string, what: string, fn: () => Promise<any>) => Promise<any>} o.only  one slow thing at a time for a person
 * @param {(userId: string) => Promise<void>} o.needMachine
 */
export function sharedFolders({ db, provisioner, only, needMachine }) {
  const known = (id, code) => { if (typeof id !== 'string') throw new Refused(code); };
  /** One of the person's own, in tx. It stays as it is until tx ends. */
  async function own(tx, userId, id) {
    const { rows: [f] } = await tx.query('SELECT id FROM shared_folders WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE', [id, userId]);
    if (!f) throw new Refused('no_such_folder');
  }
  /** Why the person can't have another by that name now, or null. */
  async function cannot(tx, userId, name) {
    const { rows } = await tx.query('SELECT name FROM shared_folders WHERE user_id = $1 AND deleted_at IS NULL', [userId]);
    return rows.some((f) => f.name === name) ? 'folder_taken' : rows.length >= MAX_FOLDERS ? 'too_many_folders' : null;
  }
  return {
    /** deleting: its files aren't confirmed gone yet; no bot has it any more. */
    folders: async (userId) => (await db.query(`SELECT f.id, f.name, f.deleted_at IS NOT NULL AS deleting,
        ARRAY(SELECT s.bot_id::text FROM shared_folder_bots s JOIN bots b ON b.id = s.bot_id WHERE s.folder_id = f.id AND b.deleted_at IS NULL ORDER BY b.created_at, b.id) AS bots
      FROM shared_folders f WHERE f.user_id = $1 ORDER BY f.created_at, f.id`, [userId])).rows,

    /** The person's first one takes about a minute: their machine starts again with the disk for it. */
    async makeFolder(userId, { name, bots = [] }, { claim } = {}) {
      if (typeof name !== 'string' || !FOLDER_NAME.test(name)) throw new Refused('bad_folder');
      if (!Array.isArray(bots) || bots.length > 20 || bots.some((b) => typeof b !== 'string')) throw new Refused('no_such_bot');
      await needMachine(userId);
      await only(userId, 'folder', async () => {
        const no = await cannot(db, userId, name);
        if (no) throw new Refused(no);
        await provisioner.addShared(userId, { claim });
        await db.transaction(async (tx) => {
          await tx.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]); // one of these at a time, from any process
          const since = await cannot(tx, userId, name);
          if (since) throw new Refused(since);
          const { rows: [f] } = await tx.query('INSERT INTO shared_folders (user_id, name) VALUES ($1, $2) RETURNING id', [userId, name]);
          const chosen = [...new Set(bots)];
          const { rowCount } = await tx.query(`INSERT INTO shared_folder_bots (folder_id, bot_id, user_id)
            SELECT $1, id, user_id FROM bots WHERE user_id = $2 AND id::text = ANY($3) AND deleted_at IS NULL AND ready_at IS NOT NULL`, [f.id, userId, chosen]);
          if (rowCount !== chosen.length) throw new Refused('no_such_bot');
          await claim?.(tx);
        });
      });
    },

    async setFolderBot(userId, { id, bot, on }, { claim } = {}) {
      known(id, 'no_such_folder');
      known(bot, 'no_such_bot');
      await db.transaction(async (tx) => {
        await own(tx, userId, id);
        if (on === true) {
          const { rows: [b] } = await tx.query('SELECT id FROM bots WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL', [bot, userId]);
          if (!b) throw new Refused('no_such_bot');
          await tx.query('INSERT INTO shared_folder_bots (folder_id, bot_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [id, b.id, userId]);
        } else await tx.query('DELETE FROM shared_folder_bots WHERE folder_id = $1 AND bot_id::text = $2', [id, bot]);
        await claim?.(tx);
      });
    },

    /** First no bot gets it any more, then its files go, then it is forgotten. If that breaks off, the same again finishes it. */
    async deleteFolder(userId, { id }, { claim } = {}) {
      known(id, 'no_such_folder');
      await needMachine(userId);
      await only(userId, 'folder', async () => {
        const f = await db.transaction(async (tx) => {
          const { rows: [found] } = await tx.query('UPDATE shared_folders SET deleted_at = coalesce(deleted_at, now()) WHERE id::text = $1 AND user_id = $2 RETURNING id', [id, userId]);
          if (!found) throw new Refused('no_such_folder');
          await claim?.(tx);
          return found;
        });
        await provisioner.eraseShared(userId, f.id, { claim });
        await db.query('DELETE FROM shared_folders WHERE id = $1 AND deleted_at IS NOT NULL', [f.id]);
      });
    },
  };
}
