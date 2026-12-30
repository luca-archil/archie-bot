// Runs in the browser without the page: shows a notification, and opens what it is about. It keeps nothing and fetches nothing.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('push', (event) => {
  let n = {};
  try { n = event.data.json(); } catch { /* the browser wants one shown all the same */ }
  event.waitUntil(self.registration.showNotification(n.title ?? 'archie', { body: n.body ?? 'There is something for you', tag: n.tag ?? 'archie', renotify: true, icon: '/icon.png', data: { url: n.url ?? '/' } }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url ?? '/', self.location.origin);
  event.waitUntil((async () => {
    const [page] = url.origin === self.location.origin ? (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => new URL(c.url).pathname === '/') : [];
    if (!page) return self.clients.openWindow(url.href);
    page.postMessage({ open: url.hash }); // the page is open already: it goes there itself
    return page.focus();
  })());
});
