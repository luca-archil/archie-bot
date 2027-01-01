import { dbError } from '@archie/db';
// Gateway: the stateless HTTP entry point for chat surfaces: a health check, and what they send.
import http from 'node:http';
import { NotFromSurface } from '@archie/core';

const BODY_MAX = 256 * 1024;

/**
 * @param {{ missing: readonly string[] }} config
 * @param {{ surfaces?: Record<string, import('@archie/core').Surface>, route?: ReturnType<typeof import('./router.js').createRouter>,
 *   log?: (event: string, fields?: Record<string, string>) => void }} [o]   the paths of a surface that isn't there don't exist
 */
export function createGateway(config, { surfaces = {}, route, log = () => {} } = {}) {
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
    const surface = req.method === 'POST' && Object.values(surfaces).find((s) => s.paths.includes(url.pathname));
    if (surface) {
      // The log gets what kind of error it was, never what someone wrote.
      return from(surface, req, res).catch((err) => {
        log('request failed', { surface: surface.name, ...dbError(err) });
        if (!res.headersSent) send(res, 500, { ok: false, error: 'failed' }); // the service sends the event again
      });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  });

  async function from(surface, req, res) {
    const raw = await read(req);
    if (!raw) return send(res, 413, { ok: false, error: 'too large' });
    let incoming;
    try {
      incoming = await surface.receive({ headers: req.headers, raw });
    } catch (err) {
      if (err instanceof NotFromSurface) return send(res, 401, { ok: false, error: `not from ${surface.name}` });
      throw err;
    }
    if (!incoming) return send(res, 200, surface.answer(null, null));
    if (!incoming.kind) return send(res, 200, incoming);
    const alone = surface.begin && await route.aside?.(incoming);
    if (alone?.later) {
      // It decides something, so our answer goes as a request of its own: that this one was written doesn't say that the service took it in time. This one then has no words.
      // Slack wants both: this one answered in time, or it shows that the press failed, and then the other, which it takes late as well.
      if (surface.inTime && !(await sent(res, {}) && surface.inTime(incoming))) return log('gone before it was answered', { surface: surface.name });
      const taken = await surface.begin(incoming).then(() => true, (err) => { log('gone before it was answered', { surface: surface.name, ...dbError(err) }); return false; });
      if (!surface.inTime) res.writeHead(202).end();
      if (!taken) return;
      const done = await alone.later().catch((err) => { log('request failed', { surface: surface.name, ...dbError(err) }); return null; });
      return surface.finish(incoming, done?.text ?? null, !done, done?.alone ? { alone: true } : { replace: true }).catch((err) => log('could not answer', dbError(err)));
    }
    if (alone) { // Slack has no note in a channel to open, so nothing to say
      const card = surface.aside && await alone.now();
      return send(res, 200, card ? surface.aside(card.text, card) : {});
    }
    const deferred = route.opens?.(incoming) ? null : surface.defer?.(incoming);
    if (deferred) {
      // Not taken any more: the person has been told it failed, so doing it now would surprise them.
      if (!await sent(res, deferred)) return log('gone before it was answered', { surface: surface.name });
      const done = await route(incoming).catch((err) => { log('request failed', { surface: surface.name, ...dbError(err) }); return null; });
      await surface.finish(incoming, done?.answer ?? null, !done, done?.check && { check: done.check, link: done.link }).catch((err) => log('could not answer', dbError(err)));
      return done?.later?.().catch((err) => log('could not answer', dbError(err)));
    }
    const { answer, errors, link, form, later } = await route(incoming);
    // A form that doesn't open is told, in the same three seconds.
    const opened = form && await surface.open(incoming, form).catch((err) => { log('could not open a form', { surface: surface.name, ...dbError(err) }); return null; });
    if (!opened && incoming.kind === 'press') { // a button that opens a form: there was nothing to open, or it failed, which is told
      if (await sent(res, surface.defer(incoming)) && form) await surface.finish(incoming, null, true).catch((err) => log('could not answer', dbError(err)));
      return;
    }
    send(res, 200, opened ?? surface.answer(form ? 'I couldn\'t open the form. Try again in a moment.' : answer ?? null, incoming, errors, link));
    await later?.().catch((err) => log('could not answer', dbError(err)));
  }
}

/** What a surface's listen() calls: like a request, but there is nobody to tell that it failed, so that is thrown. */
export const listener = (route, log) => async (incoming) => {
  const { answer, later } = await route(incoming);
  later?.().catch((err) => log('could not answer', dbError(err)));
  return answer ?? null;
};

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

/** True once it is on its way; false if nobody is there any more. */
const sent = (res, body) => new Promise((resolve) => {
  if (res.destroyed) return resolve(false);
  res.once('finish', () => resolve(true));
  res.once('close', () => resolve(false));
  send(res, 200, body);
});

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
