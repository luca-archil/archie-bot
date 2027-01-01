// The live connection to Discord's gateway: the only way to hear ordinary messages. It stays open as long as the
// process; after a drop it goes on with the same session, and Discord sends what was missed in between (for a few
// minutes: after that there is a new session, and nothing is sent again). With a store, a restarted process does the same.

const VERSION = '/?v=10&encoding=json';
const KEEP = 4000; // our close code: any but 1000 and 1001 keeps the session
const HOPELESS = [4004, 4010, 4011, 4012, 4013, 4014]; // wrong token or settings: trying again can't help
const NO_SESSION = [4003, 4007, 4009];
const TRIES = 12;

/**
 * @param {object} o
 * @param {() => Promise<string>} o.address   where to open a new session
 * @param {string} o.token
 * @param {number} o.intents
 * @param {(type: string, data: object, self: string) => Promise<void>} o.handle   one at a time, in order; again if it fails
 * @param {(type: string, data: object) => void} [o.instant]   told of everything the moment it comes, before handle and never again: for what has to be answered within seconds. Must not throw
 * @param {(event: string, fields?: object) => void} [o.log]
 * @param {string} [o.expectSelf]   the bot user this token must be: any other one in READY ends the connection for good
 * @param {() => Promise<void>} [o.beforeSend]   asked before every connection, identify and resume; if it throws, the connection ends for good ('fenced')
 * @param {(code: number) => void} [o.onHopeless]   called once when Discord refuses the token or settings for good
 * @param {{ load: () => Promise<{ session: object|null, wait: number }>, save: (session: object, resumingMs: number) => Promise<boolean> }} [o.store]   keeps the session
 *   for the next process. It may send again what was being handled when this one ended, so handling twice must be harmless.
 * @param {() => number} [o.now]   @param {() => number} [o.steady]   a clock nobody sets
 *    @param {number} [o.tickMs]   @param {number} [o.waitMs]
 * @param {number} [o.resumeMs]   how long a newer process waits for this one when it is just going back to the session
 * @returns {() => Promise<void>} closes it
 */
export function openLive({ address, token, intents, handle, instant = () => {}, store = null, expectSelf = null, beforeSend = null, log = () => {}, onHopeless = () => {}, now = Date.now, steady = () => performance.now(), tickMs = 1000, waitMs = 1000, resumeMs = 20_000 }) {
  // { id, url, self, seq, done, hole }: seq is the last one received; up to done all are handled; hole: one after it wasn't
  let session = null;
  const bye = store ? KEEP : 1000; // also once it is someone else's: they may not have come back to it yet
  let loaded = !store;
  let saving = null;
  let unsaved = false;
  let resuming = null; // since when a Resume of ours may be on its way to Discord
  // now() can be set back, and steady() may stand still while the machine is paused: the longer one is safe.
  const since = (t) => Math.max(now() - t.now, steady() - t.steady);
  let close = null; // ends the connection there is now
  let stopped = false;
  let fails = 0;
  let stuck = 0; // connections in a row that greeted us but never let us in
  let timer = null;
  let queue = Promise.resolve(); // outlives a connection, so what was received is never asked for again
  let wake = () => {};
  const pause = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

  /** Keeps the session. If a newer process has it, this one leaves it alone from now on and gets its own: both hear
   *  everything then, and handling twice is harmless. Throws when it can't tell. */
  async function keep() {
    const { id, url, self, done } = session;
    if (await store.save({ id, url, self, seq: done }, resuming ? Math.max(0, resumeMs - since(resuming)) : 0)) return;
    log('a newer process has the discord session');
    store = null;
    session = null;
    close?.();
  }
  /** Writes one at a time; what is handled meanwhile goes with the next. */
  function save() {
    if (!store || !session) return saving;
    unsaved = true;
    saving ??= (async () => {
      while (unsaved && store && session) {
        unsaved = false;
        try { await keep(); } catch (err) { log('could not save the discord session', { error: err.name }); }
      }
      saving = null;
    })();
    return saving;
  }

  /** @returns {Promise<boolean>} whether it was handled; if not, the next process should get it */
  async function one(type, data, self) {
    for (let i = 0; !stopped; i++) {
      try { await handle(type, data, self); return true; } catch (err) {
        // Nobody sends it again, unlike Slack, so it is kept here while the database or Discord is away.
        if (i >= TRIES) { log('discord event given up', { type, error: err.name }); return false; }
        if (stopped) return false;
        log('discord event failed, trying again', { type, error: err.name });
        await pause(Math.min(waitMs * 2 ** i, 30 * waitMs));
      }
    }
    return false;
  }
  function later(ms) {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => { connect().catch((err) => { log('discord not reachable', { error: err.name }); retry(); }); }, ms);
  }
  /** At once the first time, then less and less often: Discord allows 1000 new sessions a day. */
  function retry(least = 0) {
    const ms = fails ? Math.min(waitMs * 2 ** (fails - 1), 60 * waitMs) * (0.5 + Math.random() / 2) : 0;
    fails++;
    later(Math.max(ms, least));
  }

  async function connect() {
    if (!loaded) {
      const { session: s, wait } = await store.load();
      // Discord sends to whoever came back last, so the process before has to be done with that first.
      if (wait) await pause(wait);
      if (stopped) return;
      loaded = true;
      // A saved session of another bot user is never resumed (a token that went to another bot of the same app, or a record left behind).
      if (s && !(expectSelf && s.self !== expectSelf)) session = { ...s, done: s.seq };
    }
    await saving;
    if (beforeSend) { try { await beforeSend(); } catch { stopped = true; onHopeless('fenced'); return; } }
    const asked = { now: now(), steady: steady() };
    if (store && session) {
      resuming = asked;
      await keep(); // never back to a session that may be a newer process's: not knowing is an error too
    }
    const url = session?.url ?? await address();
    if (stopped) return;
    const ws = new WebSocket(url + VERSION);
    const opened = now();
    let greeted = false;
    let readyAt = null;
    let moved = opened; // when it last got further
    let acked = true;
    let beat = null;
    let over = false;
    const say = (op, d) => { if (ws.readyState === 1) ws.send(JSON.stringify({ op, d })); };
    const end = (least, code = KEEP) => {
      if (over) return;
      over = true;
      clearTimeout(beat);
      clearInterval(clock);
      close = null;
      try { ws.close(code); } catch { /* it is gone already */ }
      if (readyAt !== null && now() - readyAt > 30 * waitMs) fails = 0;
      if (!greeted && fails > 8) session = null; // its address may be gone for good
      retry(least);
    };
    const pulse = (every, first) => {
      beat = setTimeout(() => {
        if (!acked) { log('discord went quiet, reconnecting'); return end(); }
        acked = false;
        say(1, session?.seq ?? null);
        pulse(every, every);
      }, first);
    };
    // When this machine was paused the connection is dead but looks open. The clock has jumped then.
    let last = opened;
    const clock = setInterval(() => {
      const jumped = now() - last > 10 * tickMs;
      last = now();
      if (jumped) { log('paused for a while, reconnecting to discord'); end(); } else if (readyAt === null && last - moved > 15 * tickMs) {
        log('discord did not let us in, reconnecting');
        if (greeted && ++stuck > 2) session = null; // then a new one
        end();
      }
    }, tickMs);
    close = end;

    ws.onmessage = ({ data }) => {
      if (over) return;
      const m = JSON.parse(data);
      if (m.op === 0) {
        moved = now(); // after a drop, what was missed comes before RESUMED
        if (m.t === 'READY' && expectSelf && m.d.user?.id !== expectSelf) {
          stopped = true; log('discord connected as another bot than the one recorded', {}); onHopeless('wrong_bot'); end(); ws.close(1000); return;
        }
        if (m.t === 'READY') session = { id: m.d.session_id, url: m.d.resume_gateway_url, self: m.d.user.id, seq: m.s, done: m.s };
        else if (session) session.seq = m.s;
        if (m.t === 'READY' || m.t === 'RESUMED') { resuming = null; save(); } // a newer process may have come meanwhile
        if (m.t === 'READY' || m.t === 'RESUMED') { readyAt = now(); stuck = 0; log(m.t === 'READY' ? 'discord connected' : 'discord connected again'); } else if (session) {
          const from = session;
          instant(m.t, m.d);
          queue = queue.then(async () => {
            if (!await one(m.t, m.d, from.self)) from.hole = true;
            if (from.hole) return; // later ones are handled, but the next process starts before this one
            from.done = m.s;
            if (from === session) save();
          });
        }
      } else if (m.op === 1) say(1, session?.seq ?? null);
      else if (m.op === 7) end();
      else if (m.op === 9) { if (!m.d) session = null; end(waitMs * (1 + 4 * Math.random())); } else if (m.op === 10) {
        greeted = true;
        pulse(m.d.heartbeat_interval, m.d.heartbeat_interval * Math.random());
        if (store && session && since(asked) > resumeMs / 2) return end(); // too late to be sure nobody else has it
        const resumed = session;
        Promise.resolve().then(() => beforeSend?.()).then(() => {
          if (resumed) say(6, { token, session_id: resumed.id, seq: resumed.seq });
          else say(2, { token, intents, properties: { os: 'linux', browser: 'archie', device: 'archie' } });
        }, () => { stopped = true; onHopeless('fenced'); end(); ws.close(1000); });
      } else if (m.op === 11) acked = true;
    };
    ws.onclose = ({ code }) => {
      if (over) return;
      if (HOPELESS.includes(code)) { stopped = true; log('discord refused the connection: check the bot token and the app\'s settings', { code }); onHopeless(code); return end(); }
      if (NO_SESSION.includes(code)) session = null;
      log('discord connection lost, reconnecting', { code });
      end();
    };
    ws.onerror = () => {}; // a close always follows
  }

  later(0);
  return async () => {
    stopped = true;
    wake();
    clearTimeout(timer);
    close?.(0, bye);
    await queue;
    await save();
  };
}
