// Notifications in this browser: whether it can show them, and switching them on and off. What the server knows of it comes with /api/state.
const bytes = (key) => Uint8Array.from(atob(key.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
const same = (a, b) => !!a && String(new Uint8Array(a)) === String(b);
const failed = (code) => Object.assign(new Error(code), { code });

export function createPhone({ window, navigator, call }) {
  const { serviceWorker, userAgent = '', maxTouchPoints = 0 } = navigator;
  const can = !!(serviceWorker && window.PushManager && window.Notification);
  const apple = /iPhone|iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1); // there only a page on the home screen can
  const current = async () => (await serviceWorker.getRegistration('/'))?.pushManager.getSubscription() ?? null;
  let last = Promise.resolve();
  const inTurn = (fn) => { last = last.then(fn, fn); return last; };

  async function subscribe(key) {
    await serviceWorker.register('/push.js');
    const { pushManager } = await serviceWorker.ready;
    let sub = await pushManager.getSubscription();
    if (sub && !same(sub.options.applicationServerKey, bytes(key))) { await sub.unsubscribe(); sub = null; } // made for an archie with another key
    sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
    const { endpoint, keys } = sub.toJSON();
    const { error } = await call('/api/phone/on', { endpoint, p256dh: keys.p256dh, auth: keys.auth });
    if (error) { await sub.unsubscribe(); throw failed(error); }
  }

  return {
    /** @param {{ key: string, endpoint: string|null }|null} server  @returns {Promise<'none'|'home_screen'|'cannot'|'blocked'|'off'|'on'>} */
    look: (server) => inTurn(async () => {
      if (!server) return 'none';
      if (!can) return apple ? 'home_screen' : 'cannot';
      if (window.Notification.permission === 'denied') return 'blocked';
      const sub = await current();
      if (!sub) return 'off';
      // Nobody signed in here asked for them: they were an earlier person's.
      if (!server.endpoint) { await sub.unsubscribe(); return 'off'; }
      if (sub.endpoint !== server.endpoint || !same(sub.options.applicationServerKey, bytes(server.key))) await subscribe(server.key); // the browser gave it a new address
      return 'on';
    }),
    /** From a press: the browser asks the person only then. */
    async on({ key }) {
      if (await window.Notification.requestPermission() !== 'granted') throw failed('phone_not_allowed');
      await inTurn(() => subscribe(key)).catch((err) => { throw err.code && typeof err.code === 'string' ? err : failed('phone_failed'); });
    },
    off: () => inTurn(async () => {
      await call('/api/phone/off', {});
      await (await current())?.unsubscribe();
    }),
    /** Signed out: the server has forgotten this browser already. */
    leave: () => (can ? inTurn(async () => { await (await current())?.unsubscribe(); }).catch(() => {}) : undefined),
    /** fn is called with the part after "#" of what was pressed, when the page was open already. */
    onOpen(fn) { serviceWorker?.addEventListener('message', ({ data }) => { if (typeof data?.open === 'string') fn(data.open); }); serviceWorker?.startMessages?.(); },
  };
}
