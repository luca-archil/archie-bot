// Runs in the browser without the page: shows a notification, and opens what it is about. It keeps nothing.
// One may arrive after its person signed out here, or late: what it says is shown only if the server says that it is for who is signed in now.
self.addEventListener('install', () => self.skipWaiting());
async function toShow(event) {
  try {
    const n = event.data.json();
    const { id } = await (await fetch('/api/phone', { cache: 'no-store', signal: AbortSignal.timeout(8000) })).json();
    if (id && id === n.to) return n;
  } catch { /* as when it isn't */ }
  return { title: 'archie', body: 'Open archie to see what is new', tag: 'archie', url: '/' }; // the browser wants one shown all the same
}
self.addEventListener('push', (event) => event.waitUntil(toShow(event).then(({ title, body, tag, url }) =>
  self.registration.showNotification(title, { body, tag, renotify: true, icon: '/icon.png', data: { url } }))));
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
