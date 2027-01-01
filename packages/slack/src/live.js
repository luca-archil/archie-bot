// The live connection of a bot's own Slack app (Slack's Socket Mode): archie opens it, so the app needs no address of ours.
// Slack sends each event in an envelope and wants it back by its id. It goes back only once the event is handled, so one
// that was being handled when the process ended is Slack's to send again: handling twice must be harmless.
import { WebSocket } from 'ws';

const TRIES = 5;
/** Slack's own addresses only: the one it gives holds a ticket. */
export const slackAddress = (url) => { const u = URL.parse(url); return u?.protocol === 'wss:' && !u.username && !u.password && u.hostname.endsWith('.slack.com'); };

/** An error that trying again can't help. */
export const hopeless = (why) => Object.assign(new Error(`Slack: ${why}`), { hopeless: why });

/**
 * @param {object} o
 * @param {() => Promise<string>} o.address   asked for every connection; an error with `hopeless` ends it all
 * @param {string} o.appId   the app this must be: Slack names it when the connection opens
 * @param {(payload: object) => Promise<void>} o.handle   one at a time, in order; again if it fails; an error with `hopeless` ends it all
 * @param {(payload: object) => void} [o.press]   a button was pressed: given back at once, since Slack waits three seconds, and never sent again
 * @param {(event: string, fields?: object) => void} [o.log]   never told an address, a token or what someone wrote
 * @param {(why: string) => void} [o.onHopeless]   called once
 * @param {(url: string) => boolean} [o.trusted]
 * @param {() => number} [o.now]   @param {number} [o.tickMs]   @param {number} [o.waitMs]
 * @returns {() => Promise<void>} closes it, after what is being handled
 */
export function openSocket({ address, appId, handle, press = () => {}, log = () => {}, onHopeless = () => {}, trusted = slackAddress, now = Date.now, tickMs = 1000, waitMs = 1000 }) {
  const open = new Set(); // connections; two for a moment when Slack asks for a new one
  let latest = null;
  let stopped = false;
  let fails = 0;
  let timer = null;
  let queue = Promise.resolve();
  let wake = () => {};
  const pause = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

  function halt() {
    stopped = true;
    wake();
    clearTimeout(timer);
  }
  function giveUp(why) {
    if (stopped) return;
    halt();
    for (const c of [...open]) c.drop();
    log('slack refused the connection', { reason: why });
    onHopeless(why);
  }
  /** At once the first time, then less and less often. */
  function retry() {
    if (stopped) return;
    const ms = fails ? Math.min(waitMs * 2 ** (fails - 1), 60 * waitMs) * (0.5 + Math.random() / 2) : 0;
    fails++;
    clearTimeout(timer);
    timer = setTimeout(() => {
      connect().catch((err) => {
        if (err.hopeless) return giveUp(err.hopeless);
        log('slack not reachable', { error: err.name });
        retry();
      });
    }, ms);
  }

  /** @returns {Promise<boolean>} whether it was handled */
  async function one(payload) {
    for (let i = 0; !stopped; i++) {
      try { await handle(payload); return true; } catch (err) {
        if (err.hopeless) { giveUp(err.hopeless); return false; }
        if (i >= TRIES) { log('slack event given up', { error: err.name }); return false; }
        if (stopped) return false;
        log('slack event failed, trying again', { error: err.name });
        await pause(waitMs * 2 ** i);
      }
    }
    return false;
  }

  async function connect() {
    const url = await address();
    if (stopped) return;
    if (!trusted(url)) throw new Error('not an address of Slack');
    const ws = new WebSocket(url, { followRedirects: false, maxPayload: 4 * 1024 * 1024 });
    const opened = now();
    let greeted = null;
    let alive = opened;
    let last = opened;
    let asked = opened;
    let clock = null;
    const me = {
      drop() {
        if (!open.delete(me)) return;
        clearInterval(clock);
        try { ws.terminate(); } catch { /* it is gone already */ }
        if (latest !== me) return;
        latest = null;
        if (greeted !== null && now() - greeted > 30 * waitMs) fails = 0;
        retry();
      },
    };
    open.add(me);
    latest = me;
    // When this machine was paused the connection is dead but looks open. The clock has jumped then.
    clock = setInterval(() => {
      const t = now();
      const jumped = t - last > 10 * tickMs;
      last = t;
      if (jumped || t - alive > 40 * tickMs || (greeted === null && t - opened > 15 * tickMs)) { log('slack went quiet, reconnecting'); return me.drop(); }
      if (ws.readyState === 1 && t - asked >= 10 * tickMs) { asked = t; ws.ping(); }
    }, tickMs);

    ws.on('ping', () => { alive = now(); });
    ws.on('pong', () => { alive = now(); });
    ws.on('error', () => {}); // a close always follows
    ws.on('close', () => { if (open.has(me)) { log('slack connection lost, reconnecting'); me.drop(); } });
    ws.on('message', (data) => {
      if (!open.has(me) || stopped) return;
      alive = now();
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m?.type === 'hello') {
        if (m.connection_info?.app_id !== appId) return giveUp('wrong_app');
        greeted = now();
        for (const c of [...open]) if (c !== me) c.drop(); // the one Slack asked to replace
        log('slack connected');
      } else if (m?.type === 'disconnect') {
        if (m.reason === 'link_disabled') return giveUp('link_disabled');
        // Slack is about to close it. It stays until the next one is there, so nothing falls in between.
        if (latest === me) { latest = null; if (greeted !== null) fails = 0; retry(); }
      } else if (greeted !== null && m?.type === 'interactive' && typeof m.envelope_id === 'string') {
        if (ws.readyState !== 1) return;
        ws.send(JSON.stringify({ envelope_id: m.envelope_id }));
        press(m.payload);
      } else if (greeted !== null && typeof m?.envelope_id === 'string') {
        queue = queue.then(async () => {
          if (stopped) return; // not given back: Slack sends it to the next process
          if ((m.type !== 'events_api' || await one(m.payload)) && ws.readyState === 1) ws.send(JSON.stringify({ envelope_id: m.envelope_id }));
        });
      }
    });
  }

  retry();
  return async () => {
    halt();
    await queue;
    for (const c of [...open]) c.drop();
  };
}

/** Opens one connection only to hear which app it belongs to, and closes it. An event sent to it is not given back, so Slack sends it again. */
export function greeting(url, { trusted = slackAddress, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!trusted(url)) throw new Error('not an address of Slack');
    const ws = new WebSocket(url, { followRedirects: false, maxPayload: 4 * 1024 * 1024 });
    const end = (done, x) => { clearTimeout(late); ws.removeAllListeners('close'); ws.terminate(); done(x); };
    const late = setTimeout(() => end(reject, new Error('Slack did not answer')), timeoutMs);
    ws.on('error', () => {});
    ws.on('close', () => end(reject, new Error('Slack closed the connection')));
    ws.on('message', (data) => {
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m?.type === 'hello') end(resolve, String(m.connection_info?.app_id ?? ''));
    });
  });
}
