import http from 'node:http';
import { pathToFileURL } from 'node:url';

export function startPeerChecks({ url, fetchPeer = globalThis.fetch, intervalMs = 15_000, timeoutMs = 4000, log = console.error }) {
  const target = new URL(url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if ((target.protocol !== 'https:' && !(loopback && target.protocol === 'http:'))
      || target.username || target.password || target.search || target.hash || !['/', '/healthz'].includes(target.pathname)) {
    throw new Error('Expected an HTTPS peer health URL');
  }
  target.pathname = '/healthz';
  let stopped = false;
  let timer;
  let controller;
  async function check() {
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref();
    try {
      const response = await fetchPeer(target.href, { redirect: 'error', signal: controller.signal });
      await response.body?.cancel();
      if (!response.ok && !stopped) log('Peer health check returned an unhealthy response');
    } catch {
      if (!stopped) log('Peer health check failed');
    } finally {
      clearTimeout(timeout);
      if (!stopped) {
        timer = setTimeout(check, intervalMs);
        timer.unref();
      }
    }
  }
  void check();
  return () => {
    stopped = true;
    clearTimeout(timer);
    controller.abort();
  };
}

export function startKeeper({ url, port = 8080, ...options }) {
  const stopChecks = startPeerChecks({ url, ...options });
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/healthz') {
      res.writeHead(404).end();
      return;
    }
    // An unavailable peer must still be able to wake this service.
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  server.once('close', stopChecks);
  server.once('error', stopChecks);
  server.listen(port, '0.0.0.0');
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = startKeeper({ url: process.env.ARCHIE_HEALTH_URL, port: Number(process.env.PORT || 8080) });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
