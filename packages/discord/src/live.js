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
 * @param {(event: string, fields?: object) => void} [o.log]
 * @param {{ load: () => Promise<object|null>, save: (session: object) => Promise<boolean> }} [o.store]   keeps the session
 *   for the next process. It may send again what was being handled when this one ended, so handling twice must be harmless.
 * @param {() => number} [o.now]   @param {number} [o.tickMs]   @param {number} [o.waitMs]
 * @returns {() => Promise<void>} closes it
 */
export function openLive({ address, token, intents, handle, store = null, log = () => {}, now = Date.now, tickMs = 1000, waitMs = 1000 }) {
  let session = null; // { id, url, self, seq, done }: seq is the last one received, done the last one handled
  let loaded = !store;
  let saving = null;
  let unsaved = false;
  let close = null; // ends the connection there is now
  let stopped = false;
  let fails = 0;
  let stuck = 0; // connections in a row that greeted us but never let us in
  let timer = null;
  let queue = Promise.resolve(); // outlives a connection, so what was received is never asked for again
  let wake = () => {};
  const pause = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

  /** Writes one at a time; what is handled meanwhile goes with the next. */
  function save() {
    if (!store || !session) return saving;
    unsaved = true;
    saving ??= (async () => {
      while (unsaved && store && session) {
        unsaved = false;
        const { id, url, self, done } = session;
        try {
          if (!await store.save({ id, url, self, seq: done })) {
            log('a newer process has the discord session');
            store = null; // the next connection here gets its own
            session = null;
          }
        } catch (err) { log('could not save the discord session', { error: err.name }); }
      }
      saving = null;
    })();
    return saving;
  }

  /** @returns {Promise<boolean>} whether it is done with; if not, the next process should get it */
  async function one(type, data, self) {
    for (let i = 0; !stopped; i++) {
      try { await handle(type, data, self); return true; } catch (err) {
        // Nobody sends it again, unlike Slack, so it is kept here while the database or Discord is away.
        if (i >= TRIES) { log('discord event given up', { type, error: err.name }); return true; }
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
      const s = await store.load();
      loaded = true;
      if (s) session = { ...s, done: s.seq };
    } else await save(); // so we know if a newer process has gone on with this session: then we leave it alone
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
        if (m.t === 'READY') session = { id: m.d.session_id, url: m.d.resume_gateway_url, self: m.d.user.id, seq: m.s, done: m.s };
        else if (session) session.seq = m.s;
        if (m.t === 'READY') save();
        if (m.t === 'READY' || m.t === 'RESUMED') { readyAt = now(); stuck = 0; log(m.t === 'READY' ? 'discord connected' : 'discord connected again'); } else if (session) {
          const from = session;
          queue = queue.then(async () => {
            if (!await one(m.t, m.d, from.self)) return;
            from.done = m.s;
            if (from === session) save();
          });
        }
      } else if (m.op === 1) say(1, session?.seq ?? null);
      else if (m.op === 7) end();
      else if (m.op === 9) { if (!m.d) session = null; end(waitMs * (1 + 4 * Math.random())); } else if (m.op === 10) {
        greeted = true;
        pulse(m.d.heartbeat_interval, m.d.heartbeat_interval * Math.random());
        if (session) say(6, { token, session_id: session.id, seq: session.seq });
        else say(2, { token, intents, properties: { os: 'linux', browser: 'archie', device: 'archie' } });
      } else if (m.op === 11) acked = true;
    };
    ws.onclose = ({ code }) => {
      if (over) return;
      if (HOPELESS.includes(code)) { stopped = true; log('discord refused the connection: check DISCORD_BOT_TOKEN and the app\'s settings', { code }); return end(); }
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
    close?.(0, store ? KEEP : 1000);
    await queue;
    await save();
  };
}
