// A run's time. The clock the person set (ACTIVE) does not run while the run waits for their answer on a card, so a slow
// answer is not a run that ran out of time; but nothing runs forever: the whole run, waits included, ends at CAP.
// Nothing here starts a timer of its own that keeps a process alive, and nothing is read from the sandbox.

export const ACTIVE_MS = 10 * 60_000;
export const CAP_MS = 40 * 60_000;

/**
 * @param {object} o
 * @param {number} [o.activeMs]  time the run may work
 * @param {number} [o.capMs]     the whole run, waiting included
 * @param {() => Promise<number>} o.waited  milliseconds this run has spent waiting for an answer so far (decided or not yet)
 * @param {() => number} [o.now]
 * @param {number} [o.every]     how often to look, ms
 */
export function runClock({ activeMs = ACTIVE_MS, capMs = CAP_MS, waited, now = Date.now, every = 5000 }) {
  const t0 = now();
  const ctl = new AbortController();
  let why = null;
  let timer = null;

  /** @returns {Promise<'active'|'cap'|null>} */
  async function check() {
    const elapsed = now() - t0;
    if (elapsed >= capMs) return 'cap';
    let w;
    try { w = Math.min(Math.max(0, Number(await waited()) || 0), elapsed); } catch { w = 0; } // not known: the clock runs, as it would without cards
    return elapsed - w >= activeMs ? 'active' : null;
  }
  async function look() {
    if (why) return;
    const found = await check();
    if (why || !found) return; // the first reason found stays: a slower look that finishes later cannot change it
    why = found;
    clearInterval(timer);
    ctl.abort(Object.assign(new Error(why === 'cap' ? 'the run reached its longest time' : 'the run ran out of time'), { name: 'RunTimeout', why }));
  }
  timer = setInterval(() => { look().catch(() => {}); }, every);
  timer.unref?.();
  return { signal: ctl.signal, check, look, stop: () => clearInterval(timer), get why() { return why; } };
}
