// Notifications in the browser: the switch (public/phone.js), and what runs there without the page (public/push.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createPhone } from '../public/phone.js';

const [KEY, OTHER] = [Buffer.alloc(65, 1), Buffer.alloc(65, 2)].map((b) => b.toString('base64url'));

function browser({ says = 'granted', permission = 'default', can = true, userAgent = '', answer = () => ({ ok: true }) } = {}) {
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
  const serviceWorker = { register: async (path) => { did.push(path); registration = { pushManager }; }, getRegistration: async () => registration, get ready() { return Promise.resolve(registration); }, addEventListener() {} };
  const phone = createPhone({ window: can ? { PushManager: {}, Notification } : {}, navigator: { userAgent, ...(can && { serviceWorker }) }, call: async (path, body) => { did.push([path, body.endpoint]); return answer(path); } });
  return { phone, did, sub: () => sub, Notification };
}

test('switched on it is registered with the server, switched off it is gone from both', async () => {
  const b = browser();
  assert.equal(await b.phone.look({ key: KEY, endpoint: null }), 'off');
  assert.deepEqual(b.did, [], 'nothing before the person asks for it');
  await b.phone.on({ key: KEY });
  assert.deepEqual(b.did, ['/push.js', ['/api/phone/on', 'at-1']]);
  assert.equal(await b.phone.look({ key: KEY, endpoint: 'at-1' }), 'on');
  await b.phone.off();
  assert.deepEqual([b.did.slice(2), b.sub()], [[['/api/phone/off', undefined], 'left at-1'], null]);
});

test('what this browser can show, in every way it can\'t', async () => {
  const server = { key: KEY, endpoint: null };
  assert.equal(await browser().phone.look(null), 'none');
  assert.equal(await browser({ can: false }).phone.look(server), 'cannot');
  assert.equal(await browser({ can: false, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' }).phone.look(server), 'home_screen');
  assert.equal(await browser({ permission: 'denied' }).phone.look(server), 'blocked');
  const no = browser({ says: 'denied' });
  await assert.rejects(no.phone.on(server), { code: 'phone_not_allowed' });
  assert.deepEqual(no.did, []);
  const unknown = browser({ answer: () => ({ error: 'phone_unknown' }) });
  await assert.rejects(unknown.phone.on(server), { code: 'phone_unknown' });
  assert.equal(unknown.sub(), null, 'and it isn\'t left half on');
});

test('a new address or a new key is told to the server; what an earlier person switched on ends', async () => {
  const b = browser();
  await b.phone.on({ key: KEY });
  assert.equal(await b.phone.look({ key: KEY, endpoint: 'at-0' }), 'on');
  assert.deepEqual(b.did.at(-1), ['/api/phone/on', 'at-1']);
  assert.equal(await b.phone.look({ key: OTHER, endpoint: 'at-1' }), 'on');
  assert.deepEqual(b.did.slice(-2), ['left at-1', ['/api/phone/on', 'at-2']]);
  assert.equal(await b.phone.look({ key: OTHER, endpoint: null }), 'off');
  assert.equal(b.sub(), null);
  await b.phone.on({ key: OTHER });
  await b.phone.leave();
  assert.equal(b.sub(), null, 'signing out');
});

test('a notification is shown as it was sent; pressed, it opens its chat, in a page that is open already if there is one', async () => {
  const on = {};
  const did = [];
  let pages = [];
  const self = { location: { origin: 'https://archie.test' }, addEventListener: (name, fn) => { on[name] = fn; }, skipWaiting() {},
    registration: { showNotification: async (title, o) => did.push([title, o.body, o.tag, o.data.url]) },
    clients: { matchAll: async () => pages, openWindow: async (url) => did.push(url) } };
  vm.runInNewContext(await readFile(new URL('../public/push.js', import.meta.url), 'utf8'), { self, URL });
  const fire = async (name, event) => { let work; on[name]({ ...event, waitUntil: (p) => { work = p; } }); await work; };
  await fire('push', { data: { json: () => ({ title: 'Scout', body: 'Needs your OK', tag: 'ask:1', url: 'https://slack.com/app_redirect?app=A1' }) } });
  await fire('push', { data: null });
  assert.deepEqual(did.splice(0), [['Scout', 'Needs your OK', 'ask:1', 'https://slack.com/app_redirect?app=A1'], ['archie', 'There is something for you', 'archie', '/']]);
  const press = (url) => fire('notificationclick', { notification: { close: () => did.push('closed'), data: { url } } });
  await press('https://archie.test/#chat=scout');
  pages = [{ url: 'https://archie.test/how-to', focus: async () => did.push('wrong page') }, { url: 'https://archie.test/', postMessage: (m) => did.push(m.open), focus: async () => did.push('focus') }];
  await press('https://archie.test/#chat=scout');
  await press('https://slack.com/app_redirect?app=A1');
  assert.deepEqual(did, ['closed', 'https://archie.test/#chat=scout', 'closed', '#chat=scout', 'focus', 'closed', 'https://slack.com/app_redirect?app=A1']);
});
