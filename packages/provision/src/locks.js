// Per-user locks: runs share, a change (sign-in, new mounts, pause, delete) is alone.
//
// Locks: run(userId, fn(lease)), change(userId, fn(lease)), isLive(userId, leaseId)
// Lease:
//   id
//   signal        aborts if the lease is lost. What was started under it must then be ended: someone else may take over
//   hold()        throws unless the lease is certainly still ours. Call it right before starting anything in the sandbox
//   own(tx)       the same inside a transaction, which then keeps the lease: nobody else gets it before that is over
//   act(fn)       for changes to the sandbox or disks. fn(send) makes each one with send(() => api.change()), which checks
//                 the lease first. Until the answer is in, nobody else gets the lock, even if this holder is gone.
//                 send.record(save) saves what an answer said, unless someone else has taken over by then.
//                 act(fn, { claim }): claim() is also called before each change, and stops it by throwing
//   leftover      an earlier holder's change was never answered. Look at the sandbox, then call reconciled()
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * The change being made, for the code that talks to Archil: { check, unclear }. One call there can be several requests
 * (a lookup first, and the SDK sends some again by itself), so it calls check() right before each one that changes
 * something, and sets unclear if one of them got no clear answer. See archil.js.
 */
export const sending = new AsyncLocalStorage();

const plainAct = (work, { claim } = {}) => work(Object.assign(async (call) => { await claim?.(); return call(); }, { record: (save) => save() }));

/** For one process. */
export function createLocalLocks() {
  const locks = new Map();
  const live = new Set();
  const held = (mode) => (userId, fn) => {
    if (!locks.has(userId)) locks.set(userId, new RwLock());
    return locks.get(userId)[mode](async () => {
      const id = randomUUID();
      live.add(id);
      try {
        return await fn({ id, signal: new AbortController().signal, hold: async () => {}, own: async () => {}, act: plainAct, leftover: false, reconciled: async () => {} });
      } finally { live.delete(id); }
    });
  };
  return { run: held('read'), change: held('write'), isLive: async (_userId, id) => live.has(id) };
}

const IN = (n) => `(clock_timestamp() + $${n}::int * interval '1 millisecond')`;
const NOW_MS = '(extract(epoch FROM clock_timestamp()) * 1000)';
const CHANGING = 'change_id = $2 AND change_until > clock_timestamp()';
const RUNNING = `(runs -> $2::uuid::text)::numeric > ${NOW_MS}`;
const NO_CHANGE = '(change_until IS NULL OR change_until < clock_timestamp()) AND (busy_until IS NULL OR busy_until < clock_timestamp())';
// A change on its way keeps its full grace while its sender is alive. After that ($4 is 0) the time just runs out.
const STAY_BUSY = `busy_until = CASE WHEN busy_id = $2 THEN greatest(busy_until, ${IN(4)}) ELSE busy_until END`;
const SQL = {
  // Each is one UPDATE of one row whose condition reads only that row, so two processes can't both succeed.
  change: {
    take: `UPDATE user_locks SET change_id = $2, change_until = ${IN(3)}, runs = '{}' WHERE user_id = $1 AND ${NO_CHANGE}
      AND NOT EXISTS (SELECT 1 FROM jsonb_each(runs) r WHERE (r.value)::numeric > ${NOW_MS}) RETURNING busy_id`,
    renew: `UPDATE user_locks SET change_until = ${IN(3)}, ${STAY_BUSY} WHERE user_id = $1 AND ${CHANGING} RETURNING 1`,
    drop: 'UPDATE user_locks SET change_id = NULL, change_until = NULL WHERE user_id = $1 AND change_id = $2',
    live: CHANGING,
  },
  run: {
    take: `UPDATE user_locks SET runs = runs || jsonb_build_object($2::uuid::text, ${NOW_MS} + $3::int) WHERE user_id = $1 AND ${NO_CHANGE} RETURNING busy_id`,
    renew: `UPDATE user_locks SET runs = runs || jsonb_build_object($2::uuid::text, ${NOW_MS} + $3::int), ${STAY_BUSY} WHERE user_id = $1 AND ${RUNNING} RETURNING 1`,
    drop: 'UPDATE user_locks SET runs = runs - $2::uuid::text WHERE user_id = $1',
    live: RUNNING,
  },
};

/** Archil said no: the change didn't happen. That includes having no room for it. Anything else, a timeout or another 5xx, leaves it open. */
export const saidNo = (status, code) => (status >= 400 && status < 500 && status !== 408) || (status === 503 && ['no_capacity', 'runtime_retryable'].includes(code));

/**
 * For several processes on one database. Within a process, waiting is first come first served; between processes it
 * is whoever asks first once the lock is free.
 * @param {{ query: Function }} db
 * @param {{ ttlMs?: number, pollMs?: number, graceMs?: number }} [o]  a crashed holder blocks others for at most ttlMs, or
 *   graceMs after it was last heard of if it had sent a change that was never answered
 */
export function createPgLocks(db, { ttlMs = 60_000, pollMs = 500, graceMs = 120_000 } = {}) {
  const local = createLocalLocks();
  const pause = () => new Promise((r) => { setTimeout(r, pollMs); });
  const held = (mode) => (userId, fn) => local[mode](userId, async () => {
    const id = randomUUID();
    const sql = SQL[mode];
    const did = async (text, ...params) => (await db.query(text, [userId, id, ...params])).rows.length > 0;
    await db.query('INSERT INTO user_locks (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
    let from;
    let left;
    for (;;) {
      from = Date.now();
      const { rows } = await db.query(sql.take, [userId, id, ttlMs]);
      if (rows.length) { left = rows[0].busy_id; break; }
      await pause();
    }
    const lost = new AbortController();
    // why: what was seen, so a lost lock can be told apart later: refused by the database, or no answer in time.
    const gone = (why) => { if (!lost.signal.aborted) lost.abort(new Error("lost the lock on this user's sandbox", why && { cause: why })); return lost.signal.reason; };
    let over = false;
    let acting = 0; // changes being made now
    let timer;
    // Given up on a little before the database does, measured from before the request, so there is no overlap.
    const giveUpAt = () => from + ttlMs * 0.8;
    const renew = async () => {
      const asked = Date.now();
      if (!await did(sql.renew, ttlMs, acting ? graceMs : 0)) return false;
      from = Math.max(from, asked);
      return true;
    };
    const beat = async () => {
      let no = false;
      await Promise.race([
        renew().then((ok) => { no = !ok; }, () => {}),
        new Promise((r) => { setTimeout(r, Math.max(0, giveUpAt() - Date.now())).unref?.(); }),
      ]);
      if (over) return;
      if (no || Date.now() >= giveUpAt()) gone(no ? 'the database no longer had it' : `no answer within ${Math.round(ttlMs * 0.8)} ms of the last one`);
      else timer = setTimeout(beat, Math.min(ttlMs / 4, giveUpAt() - Date.now()));
    };
    timer = setTimeout(beat, ttlMs / 4);

    const hold = async () => {
      if (lost.signal.aborted) throw lost.signal.reason;
      // No answer counts as lost: better to stop than to act without the lock.
      if (!await renew().catch(() => false) || lost.signal.aborted || Date.now() >= giveUpAt()) throw gone();
    };
    /** hold() for a transaction that writes what goes with this change. Nobody else gets the lock before that transaction is over. */
    const own = async (tx) => {
      if (lost.signal.aborted) throw lost.signal.reason;
      if (!(await tx.query(`SELECT 1 FROM user_locks WHERE user_id = $1 AND ${sql.live} FOR UPDATE`, [userId, id])).rows.length) throw gone('the database no longer had it');
    };
    /** Say that a change is on its way. Waits for one that another run has sent. */
    const mark = async () => {
      for (;;) {
        await hold();
        if (await did(`UPDATE user_locks SET busy_id = $2, busy_until = ${IN(3)} WHERE user_id = $1 AND ${sql.live}
          AND (busy_id IS NULL OR busy_id = $2 OR busy_until < clock_timestamp()) RETURNING 1`, graceMs)) {
          if (lost.signal.aborted || Date.now() >= giveUpAt()) throw gone();
          return;
        }
        await pause();
      }
    };
    let open = false; // a change of ours that was never clearly answered: only time closes it
    const act = async (work, { claim } = {}) => {
      acting++;
      try { return await changing(work, claim); } finally { acting--; }
    };
    const changing = async (work, claim) => {
      await mark();
      const send = async (call) => {
        let stopped; // by us, so not sent
        // The claim last, and nothing to wait for after it: it could run out meanwhile. The lease is kept up by then.
        const check = async () => {
          try {
            await mark();
            await claim?.();
            if (lost.signal.aborted || Date.now() >= giveUpAt()) throw gone();
          } catch (err) { stopped = err; throw err; }
        };
        await check();
        const change = { check, unclear: false };
        try { return await sending.run(change, call); } catch (err) { if (err !== stopped && !saidNo(err?.status, err?.code)) open = true; throw err; } finally {
          // A later answer says nothing about an earlier request: that one may still be carried out.
          if (change.unclear) open = true;
        }
      };
      // Also after the lease is lost: until the grace is over nobody else has got in, and the answer is worth keeping.
      send.record = async (save) => {
        if (!await did(`UPDATE user_locks SET busy_until = ${IN(3)} WHERE user_id = $1 AND busy_id = $2 AND busy_until > clock_timestamp() RETURNING 1`, graceMs)) throw gone();
        return save();
      };
      try { return await work(send); } finally {
        if (!open) await db.query('UPDATE user_locks SET busy_id = NULL, busy_until = NULL WHERE user_id = $1 AND busy_id = $2', [userId, id]).catch(() => {});
      }
    };
    const reconciled = async () => {
      await hold();
      await db.query('UPDATE user_locks SET busy_id = NULL, busy_until = NULL WHERE user_id = $1 AND busy_id = $2 AND busy_until < clock_timestamp()', [userId, left]);
    };
    try {
      return await fn({ id, signal: lost.signal, hold, own, act, leftover: !!left, reconciled });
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
      const { rows } = await db.query(`SELECT 1 FROM user_locks WHERE user_id = $1 AND ((${CHANGING}) OR ${RUNNING})`, [userId, id]);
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
