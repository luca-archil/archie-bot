// Gateway: the stateless HTTP entry point for chat surfaces: a health check, and Slack's events and commands.
import http from 'node:http';
import { NotFromSlack } from '@archie/slack';

const BODY_MAX = 256 * 1024;

/**
 * @param {{ missing: readonly string[] }} config
 * @param {{ slack?: import('@archie/core').Surface|null, route?: ReturnType<typeof import('./router.js').createRouter>,
 *   log?: (event: string, fields?: Record<string, string>) => void }} [o]   without slack, its paths don't exist
 */
export function createGateway(config, { slack = null, route, log = () => {} } = {}) {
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
    if (slack && req.method === 'POST' && ['/slack/events', '/slack/commands'].includes(url.pathname)) {
      // The log gets what kind of error it was, never what someone wrote.
      return fromSlack(req, res).catch((err) => {
        log('slack request failed', { error: err.name });
        if (!res.headersSent) send(res, 500, { ok: false, error: 'failed' }); // Slack sends the event again
      });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  });

  async function fromSlack(req, res) {
    const raw = await read(req);
    if (!raw) return send(res, 413, { ok: false, error: 'too large' });
    let incoming;
    try {
      incoming = await slack.receive({ headers: req.headers, raw });
    } catch (err) {
      if (err instanceof NotFromSlack) return send(res, 401, { ok: false, error: 'not from Slack' });
      throw err;
    }
    if (!incoming) return send(res, 200, {});
    if ('challenge' in incoming) return send(res, 200, { challenge: incoming.challenge });
    const { answer, later } = await route(incoming);
    send(res, 200, answer ? { response_type: 'ephemeral', text: answer.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') } : {});
    await later?.().catch((err) => log('could not answer', { error: err.message }));
  }
}

async function read(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > BODY_MAX) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
