// Per-user locks: runs share, a change (sign-in, new mounts, pause, delete) is alone.
// Each holder gets a lease: { id, signal }. `signal` aborts if the lease is lost, and then the holder must end what it
// started, because someone else may take over.
//
// Locks: run(userId, fn(lease)), change(userId, fn(lease)), isLive(userId, leaseId)
import { randomUUID } from 'node:crypto';

/** For one process. */
export function createLocalLocks() {
  const locks = new Map();
  const live = new Set();
  const held = (mode) => (userId, fn) => {
    if (!locks.has(userId)) locks.set(userId, new RwLock());
    return locks.get(userId)[mode](async () => {
      const id = randomUUID();
      live.add(id);
      try { return await fn({ id, signal: new AbortController().signal }); } finally { live.delete(id); }
    });
  };
  return { run: held('read'), change: held('write'), isLive: async (_userId, id) => live.has(id) };
}

const UNTIL = "(clock_timestamp() + $3::int * interval '1 millisecond')";
const NOW_MS = '(extract(epoch FROM clock_timestamp()) * 1000)';
const SQL = {
  // Each is one UPDATE of one row whose condition reads only that row, so two processes can't both succeed.
  change: {
    take: `UPDATE user_locks SET change_id = $2, change_until = ${UNTIL}, runs = '{}' WHERE user_id = $1
      AND (change_until IS NULL OR change_until < clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM jsonb_each(runs) r WHERE (r.value)::numeric > ${NOW_MS}) RETURNING 1`,
    renew: `UPDATE user_locks SET change_until = ${UNTIL} WHERE user_id = $1 AND change_id = $2 AND change_until > clock_timestamp() RETURNING 1`,
    drop: 'UPDATE user_locks SET change_id = NULL, change_until = NULL WHERE user_id = $1 AND change_id = $2',
  },
  run: {
    take: `UPDATE user_locks SET runs = runs || jsonb_build_object($2::uuid::text, ${NOW_MS} + $3::int) WHERE user_id = $1
      AND (change_until IS NULL OR change_until < clock_timestamp()) RETURNING 1`,
    renew: `UPDATE user_locks SET runs = runs || jsonb_build_object($2::uuid::text, ${NOW_MS} + $3::int) WHERE user_id = $1
      AND (runs -> $2::uuid::text)::numeric > ${NOW_MS} RETURNING 1`,
    drop: 'UPDATE user_locks SET runs = runs - $2::uuid::text WHERE user_id = $1',
  },
};

/**
 * For several processes on one database. Within a process, waiting is first come first served; between processes it
 * is whoever asks first once the lock is free.
 * @param {{ query: Function }} db
 * @param {{ ttlMs?: number, pollMs?: number }} [o]  a crashed holder blocks others for at most ttlMs
 */
export function createPgLocks(db, { ttlMs = 60_000, pollMs = 500 } = {}) {
  const local = createLocalLocks();
  const held = (mode) => (userId, fn) => local[mode](userId, async () => {
    const id = randomUUID();
    const sql = SQL[mode];
    await db.query('INSERT INTO user_locks (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
    let from;
    for (;;) {
      from = Date.now();
      if ((await db.query(sql.take, [userId, id, ttlMs])).rows.length) break;
      await new Promise((r) => { setTimeout(r, pollMs); });
    }
    const lost = new AbortController();
    let over = false;
    let timer;
    // Given up on a little before the database does, measured from before the request, so there is no overlap.
    const giveUpAt = () => from + ttlMs * 0.8;
    const beat = async () => {
      const asked = Date.now();
      let gone = false;
      await Promise.race([
        db.query(sql.renew, [userId, id, ttlMs]).then(({ rows }) => { if (rows.length) from = asked; else gone = true; }, () => {}),
        new Promise((r) => { setTimeout(r, Math.max(0, giveUpAt() - asked)).unref?.(); }),
      ]);
      if (over) return;
      if (gone || Date.now() >= giveUpAt()) lost.abort(new Error("lost the lock on this user's sandbox"));
      else timer = setTimeout(beat, Math.min(ttlMs / 4, giveUpAt() - Date.now()));
    };
    timer = setTimeout(beat, ttlMs / 4);
    try {
      return await fn({ id, signal: lost.signal });
    } finally {
      over = true;
      clearTimeout(timer);
      await db.query(sql.drop, [userId, id]).catch(() => {}); // it runs out by itself
    }
  });
  return {
    run: held('run'),
    change: held('change'),
    async isLive(userId, id) {
      if (!id) return false;
      const { rows } = await db.query(`SELECT 1 FROM user_locks WHERE user_id = $1 AND ((change_id = $2 AND change_until > clock_timestamp())
        OR (runs -> $2::uuid::text)::numeric > ${NOW_MS})`, [userId, id]);
      return rows.length > 0;
    },
  };
}

/** Readers share; a writer waits for them and runs alone. First come, first served. */
class RwLock {
  #readers = 0;
  #writer = false;
  #queue = [];
  read(fn) { return this.#acquire(false).then(() => this.#run(fn, false)); }
  write(fn) { return this.#acquire(true).then(() => this.#run(fn, true)); }
  async #run(fn, w) {
    try { return await fn(); } finally {
      if (w) this.#writer = false; else this.#readers--;
      this.#drain();
    }
  }
  #acquire(w) {
    return new Promise((resolve) => { this.#queue.push({ w, resolve }); this.#drain(); });
  }
  #drain() {
    while (this.#queue.length) {
      const next = this.#queue[0];
      if (next.w ? (this.#writer || this.#readers) : this.#writer) return;
      this.#queue.shift();
      if (next.w) this.#writer = true; else this.#readers++;
      next.resolve();
      if (next.w) return;
    }
  }
}
