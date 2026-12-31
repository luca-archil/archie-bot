// Where provisioning records the Archil resources it created. These records are the ownership guard: we
// only ever stop, unmount or delete a resource whose id we recorded here, never one found by listing.
//
// Store:
//   getUser(userId)            → { id, homeDiskId, profileDiskId, sandboxId, sandboxImageId } | null
//   updateUser(userId, patch)  patch keys: homeDiskId, profileDiskId, sandboxId, sandboxImageId (null clears)
//   getBot(botId)              → { id, userId, diskId, deleted, noWeb: true when its owner turned searching the web off } | null
//   updateBot(botId, patch)    patch keys: diskId
//   listBotDisks(userId)       → [{ id, diskId }] for the user's bots that have a disk, oldest first
//   addLaunch({ handle, userId, botId, sandboxId, runId, leaseId })   a run about to be sent to that sandbox; botId null: a Claude sign-in or check
//   removeLaunch(handle)       once the run is confirmed over (no error if it's already gone)
//   listLaunches(userId)       → the user's launches not confirmed over, oldest first
//   listAbandoned()            → ids of users with launches whose lease is over and that aren't a running run's

const USER_COLS = { homeDiskId: 'home_disk_id', profileDiskId: 'profile_disk_id', sharedDiskId: 'shared_disk_id', sandboxId: 'sandbox_id', sandboxImageId: 'sandbox_image_id' };
const BOT_COLS = { diskId: 'disk_id' };

function setClause(patch, cols) {
  const keys = Object.keys(patch);
  if (!keys.length) throw new TypeError('empty patch');
  for (const k of keys) if (!(k in cols)) throw new TypeError(`unknown field ${k}`);
  return { sql: keys.map((k, i) => `${cols[k]} = $${i + 2}`).join(', '), values: keys.map((k) => patch[k]) };
}

/** Postgres store over a { query(sql, params) } handle (packages/db). */
export function createPgStore(db) {
  return {
    async getUser(userId) {
      const { rows } = await db.query(
        'SELECT id, home_disk_id, profile_disk_id, shared_disk_id, sandbox_id, sandbox_image_id, deleting_at FROM users WHERE id = $1', [userId]);
      const r = rows[0];
      if (!r) return null;
      const user = {
        id: r.id, homeDiskId: r.home_disk_id, profileDiskId: r.profile_disk_id, sharedDiskId: r.shared_disk_id,
        sandboxId: r.sandbox_id, sandboxImageId: r.sandbox_image_id,
      };
      if (r.deleting_at) user.deletingAt = r.deleting_at;
      return user;
    },
    async updateUser(userId, patch) {
      const { sql, values } = setClause(patch, USER_COLS);
      const { rowCount } = await db.query(`UPDATE users SET ${sql} WHERE id = $1`, [userId, ...values]);
      if (rowCount !== 1) throw new Error(`user ${userId} not found`);
    },
    async getBot(botId) {
      const { rows } = await db.query('SELECT id, user_id, disk_id, deleted_at, no_web FROM bots WHERE id = $1', [botId]);
      const r = rows[0];
      return r ? { id: r.id, userId: r.user_id, diskId: r.disk_id, deleted: r.deleted_at !== null, ...(r.no_web && { noWeb: true }) } : null;
    },
    async updateBot(botId, patch) {
      const { sql, values } = setClause(patch, BOT_COLS);
      const { rowCount } = await db.query(`UPDATE bots SET ${sql} WHERE id = $1`, [botId, ...values]);
      if (rowCount !== 1) throw new Error(`bot ${botId} not found`);
    },
    async listBotDisks(userId) {
      const { rows } = await db.query(
        'SELECT id, disk_id FROM bots WHERE user_id = $1 AND disk_id IS NOT NULL ORDER BY created_at, id', [userId]);
      return rows.map((r) => ({ id: r.id, diskId: r.disk_id }));
    },
    async listBotFolders(botId) {
      const { rows } = await db.query(`SELECT f.id, f.name FROM shared_folder_bots m JOIN shared_folders f ON f.id = m.folder_id
        WHERE m.bot_id = $1 AND f.deleted_at IS NULL ORDER BY f.name`, [botId]);
      return rows;
    },
    async addLaunch({ handle, userId, botId, sandboxId, runId, leaseId = null }) {
      // heeds_no_web: this code goes by the owner's choice about searching the web (runBot, guests.js). Without it the database refuses (0078).
      await db.query('INSERT INTO run_launches (handle, user_id, bot_id, sandbox_id, run_id, lease_id, heeds_no_web) VALUES ($1, $2, $3, $4, $5, $6, true)',
        [handle, userId, botId, sandboxId, runId, leaseId]);
    },
    async removeLaunch(handle) {
      await db.query('DELETE FROM run_launches WHERE handle = $1', [handle]);
    },
    async listLaunches(userId) {
      const { rows } = await db.query(
        'SELECT handle, user_id, bot_id, sandbox_id, run_id, lease_id FROM run_launches WHERE user_id = $1 ORDER BY created_at, handle', [userId]);
      return rows.map((r) => ({ handle: r.handle, userId: r.user_id, botId: r.bot_id, sandboxId: r.sandbox_id, runId: r.run_id, leaseId: r.lease_id }));
    },
    async listAbandoned() {
      // A running run's launch is dealt with together with the run, by whoever takes it over.
      const { rows } = await db.query(
        `SELECT DISTINCT l.user_id FROM run_launches l LEFT JOIN user_locks k ON k.user_id = l.user_id
         WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.id::text = l.run_id AND r.status = 'running')
           AND NOT coalesce(k.change_id = l.lease_id AND k.change_until > clock_timestamp(), false)
           AND NOT coalesce((k.runs -> l.lease_id::text)::numeric > extract(epoch FROM clock_timestamp()) * 1000, false)`);
      return rows.map((r) => r.user_id);
    },
  };
}

/** In-memory store for tests and the repro script. `addUser`/`addBot` stand in for the onboarding rows. */
export function createMemoryStore() {
  const users = new Map();
  const bots = new Map();
  const launches = new Map();
  const folders = new Map(); // bot id -> [{ id, name }]
  let seq = 0;
  return {
    users,
    bots,
    folders,
    async listBotFolders(botId) { return folders.get(botId) ?? []; },
    addUser(id) { users.set(id, { id, homeDiskId: null, profileDiskId: null, sharedDiskId: null, sandboxId: null, sandboxImageId: null }); },
    addBot(id, userId) { bots.set(id, { id, userId, diskId: null, deleted: false, seq: seq++ }); },
    async getUser(id) { const u = users.get(id); return u ? { ...u } : null; },
    async updateUser(id, patch) {
      setClause(patch, USER_COLS);
      if (!users.has(id)) throw new Error(`user ${id} not found`);
      Object.assign(users.get(id), patch);
    },
    async getBot(id) {
      const b = bots.get(id);
      return b ? { id: b.id, userId: b.userId, diskId: b.diskId, deleted: b.deleted, ...(b.noWeb && { noWeb: true }) } : null;
    },
    async updateBot(id, patch) {
      setClause(patch, BOT_COLS);
      if (!bots.has(id)) throw new Error(`bot ${id} not found`);
      Object.assign(bots.get(id), patch);
    },
    async listBotDisks(userId) {
      return [...bots.values()].filter((b) => b.userId === userId && b.diskId)
        .sort((a, b) => a.seq - b.seq).map((b) => ({ id: b.id, diskId: b.diskId }));
    },
    async addLaunch({ handle, userId, botId, sandboxId, runId, leaseId = null }) {
      if (launches.has(handle)) throw new Error(`launch ${handle} already recorded`);
      launches.set(handle, { handle, userId, botId, sandboxId, runId, leaseId });
    },
    async removeLaunch(handle) { launches.delete(handle); },
    async listAbandoned() { return [...new Set([...launches.values()].map((l) => l.userId))]; },
    async listLaunches(userId) { return [...launches.values()].filter((l) => l.userId === userId).map((l) => ({ ...l })); },
  };
}
