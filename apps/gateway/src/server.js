// Gateway: the stateless HTTP entry point for chat surfaces.
// Skeleton only: a health check. Slack (step 4) and Discord (step 5) routes plug in as Surface adapters.
import http from 'node:http';

/** @param {{ missing: readonly string[] }} config */
export function createGateway(config) {
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      // A malformed request target (e.g. "//") must not take the gateway down.
      return send(res, 400, { ok: false, error: 'bad request target' });
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      // Names of unset inputs only, never values.
      return send(res, 200, { ok: true, service: 'gateway', missingConfig: config.missing });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  });
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
