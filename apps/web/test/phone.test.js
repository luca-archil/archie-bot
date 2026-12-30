// Notifications in the browser: the switch (public/phone.js), and what runs there without the page (public/push.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createPhone } from '../public/phone.js';

const [KEY, OTHER] = [Buffer.alloc(65, 1), Buffer.alloc(65, 2)].map((b) => b.toString('base64url'));

function browser({ says = 'granted', permission = 'default', can = true, userAgent = '', answer = () => ({ ok: true }) } = {}) {
  const page = { as: 'me' };
  const did = [];
  let sub = null;
  let made = 0;
  const pushManager = {
    getSubscription: async () => sub,
    subscribe: async ({ applicationServerKey: k, userVisibleOnly }) => {
      assert.equal(userVisibleOnly, true);
      const endpoint = `at-${made += 1}`;
      sub = { endpoint, options: { applicationServerKey: new Uint8Array(k).buffer }, toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }), unsubscribe: async () => { did.push(`left ${endpoint}`); sub = null; } };
      return sub;
    },
  };
  const Notification = { permission, requestPermission: async () => { Notification.permission = says; return says; } };
  let registration;
  const serviceWorker = { register: async (path) => { did.push(path); registration = { pushManager, getNotifications: async () => [{ close: () => did.push('closed') }] }; }, getRegistration: async () => registration, get ready() { return Promise.resolve(registration); }, addEventListener() {} };
  const phone = createPhone({ window: can ? { PushManager: {}, Notification } : {}, navigator: { userAgent, ...(can && { serviceWorker }) }, call: async (path, body) => { did.push([path, body.endpoint]); assert.ok(body.as); return answer(path, body); }, signedIn: () => page.as });
  return { page, phone, did, sub: () => sub, Notification };
}

test('switched on it is registered with the server, switched off the server forgets it', async () => {
  const b = browser();
  assert.equal(await b.phone.look({ key: KEY, endpoint: null, as: 'me' }), 'off');
  assert.deepEqual(b.did, [], 'nothing before the person asks for it');
  await b.phone.on({ key: KEY, as: 'me' });
  assert.deepEqual(b.did, ['/push.js', ['/api/phone/on', 'at-1']]);
  assert.equal(await b.phone.look({ key: KEY, endpoint: 'at-1', as: 'me' }), 'on');
  await b.phone.off({ as: 'me' });
  assert.deepEqual([b.did.slice(2), b.sub().endpoint], [[['/api/phone/off', undefined]], 'at-1']);
});

test('what this browser can show, in every way it can\'t', async () => {
  const server = { key: KEY, endpoint: null, as: 'me' };
  assert.equal(await browser().phone.look(null), 'none');
  assert.equal(await browser({ can: false }).phone.look(server), 'cannot');
  assert.equal(await browser({ can: false, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' }).phone.look(server), 'home_screen');
  assert.equal(await browser({ permission: 'denied' }).phone.look(server), 'blocked');
  const no = browser({ says: 'denied' });
  await assert.rejects(no.phone.on(server), { code: 'phone_not_allowed' });
  assert.deepEqual(no.did, []);
  const unknown = browser({ answer: (path) => (path.endsWith('/on') ? { error: 'phone_unknown' } : {}) });
  await assert.rejects(unknown.phone.on(server), { code: 'phone_unknown' });
});

test('looking changes nothing here; a new address is told to the server as the next one of what it knew', async () => {
  const b = browser({ answer: (_path, body) => { b.last = body; return b.no ?? { ok: true }; } });
  await b.phone.on({ key: KEY, as: 'me' });
  b.did.length = 0;
  assert.equal(await b.phone.look({ key: KEY, endpoint: null, id: null, as: 'me' }), 'off', 'an earlier person\'s, or another tab has just switched it on');
  assert.equal(await b.phone.look({ key: OTHER, endpoint: 'at-1', id: 'd1', as: 'me' }), 'off', 'archie has another key: to be switched on again');
  assert.deepEqual([b.did, b.sub().endpoint], [[], 'at-1']);
  assert.equal(await b.phone.look({ key: KEY, endpoint: 'at-0', id: 'd1', as: 'me' }), 'on');
  assert.deepEqual([b.did, b.last.was], [[['/api/phone/on', 'at-1']], 'd1']);
  b.no = { error: 'phone_moved' }; // switched off in another tab since
  await assert.rejects(b.phone.look({ key: KEY, endpoint: 'at-0', id: 'd1', as: 'me' }), { code: 'phone_moved' });
  assert.equal(b.sub().endpoint, 'at-1');
  b.no = null;
  await b.phone.on({ key: OTHER, as: 'me' });
  assert.deepEqual([b.did.slice(-2), b.last.was], [['left at-1', ['/api/phone/on', 'at-2']], undefined]);
  b.page.as = null;
  await b.phone.leave();
  assert.equal(b.did.at(-1), 'closed', 'signing out takes away what is shown');
});

test('what was begun in one sign-in changes nothing in the next, in this tab or another', async () => {
  const slow = browser();
  slow.Notification.requestPermission = async () => { slow.page.as = 'them'; return 'granted'; };
  await assert.rejects(slow.phone.on({ key: KEY, as: 'me' }), { code: 'phone_moved' });
  assert.deepEqual([slow.did, slow.sub()], [[], null], 'signed in as somebody else while the browser asked');

  let now = 'me';
  const b = browser({ answer: (_path, { as }) => (as === now ? { ok: true } : { error: 'phone_moved' }) });
  await b.phone.on({ key: KEY, as: 'me' });
  now = 'them'; // in another tab, which only the server knows
  const theirs = b.sub();
  await assert.rejects(b.phone.off({ as: 'me' }), { code: 'phone_moved' });
  await assert.rejects(b.phone.on({ key: KEY, as: 'me' }), { code: 'phone_moved' });
  assert.equal(b.sub(), theirs);
});

test('a notification is shown as it was sent, if it is for who is signed in now; pressed, it opens its chat, in a page that is open already if there is one', async () => {
  const on = {};
  const did = [];
  let pages = [];
  const self = { location: { origin: 'https://archie.test' }, addEventListener: (name, fn) => { on[name] = fn; }, skipWaiting() {},
    registration: { showNotification: async (title, o) => did.push([title, o.body, o.tag, o.data.url]) },
    clients: { matchAll: async () => pages, openWindow: async (url) => did.push(url) } };
  let answer = async () => ({ id: 'd1' });
  const fetch = async (path) => { assert.equal(path, '/api/phone'); return { json: answer }; };
  vm.runInNewContext(await readFile(new URL('../public/push.js', import.meta.url), 'utf8'), { self, URL, fetch, AbortSignal });
  const fire = async (name, event) => { let work; on[name]({ ...event, waitUntil: (p) => { work = p; } }); await work; };
  const data = { json: () => ({ title: 'Scout', body: 'Needs your OK', tag: 'ask:1', url: 'https://slack.com/app_redirect?app=A1', to: 'd1' }) };
  await fire('push', { data });
  await fire('push', { data: null });
  for (const no of [async () => ({ id: null }), async () => ({ id: 'd2' }), async () => { throw new Error('offline'); }]) { answer = no; await fire('push', { data }); }
  const plain = ['archie', 'Open archie to see what is new', 'archie', '/'];
  assert.deepEqual(did.splice(0), [['Scout', 'Needs your OK', 'ask:1', 'https://slack.com/app_redirect?app=A1'], plain, plain, plain, plain]);
  const press = (url) => fire('notificationclick', { notification: { close: () => did.push('closed'), data: { url } } });
  await press('https://archie.test/#chat=scout');
  pages = [{ url: 'https://archie.test/how-to', focus: async () => did.push('wrong page') }, { url: 'https://archie.test/', postMessage: (m) => did.push(m.open), focus: async () => did.push('focus') }];
  await press('https://archie.test/#chat=scout');
  await press('https://slack.com/app_redirect?app=A1');
  assert.deepEqual(did, ['closed', 'https://archie.test/#chat=scout', 'closed', '#chat=scout', 'focus', 'closed', 'https://slack.com/app_redirect?app=A1']);
});
