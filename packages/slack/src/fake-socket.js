// The live side of a fake Slack (Socket Mode) for tests: `slack` is a createFakeSlack(). It gives one app's events over a
// connection the app opens, and again until they are given back. Its rules come from Slack's docs; how Slack sends an event
// again here is a guess. It hasn't been compared with the real one.
import { WebSocketServer } from 'ws';

export function createFakeSocket(slack, { appToken = `xapp-1-${slack.appId}-1-fake`, botId = 'BOWN' } = {}) {
  let server;
  let n = 0;
  const pending = new Map(); // envelope id -> payload, until given back
  const sent = []; // [envelope id, event id] each time one goes out
  const errors = {}; // method -> the error Slack gives instead
  const fake = {
    appToken, pending, sent, errors, opened: 0, helloAs: slack.appId, quiet: false,
    trusted: (url) => url.startsWith('ws://127.0.0.1:'),
    async start() {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: true });
      await new Promise((r) => { server.once('listening', r); });
      server.on('connection', (ws) => {
        fake.opened++;
        if (fake.quiet) return;
        ws.on('message', (raw) => { pending.delete(JSON.parse(raw).envelope_id); });
        ws.send(JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: fake.helloAs } }));
        for (const [id, payload] of pending) give(ws, id, payload);
      });
      return fake;
    },
    async stop() { for (const ws of server.clients) ws.terminate(); await new Promise((r) => { server.close(r); }); },
    connections: () => [...server.clients].filter((ws) => ws.readyState === 1).length,
    cut() { for (const ws of server.clients) ws.terminate(); },
    tell(x) { for (const ws of server.clients) ws.send(JSON.stringify(x)); },
    /** Send what slack.event(), dmFrom() or mention() made. */
    deliver(request) {
      const id = `E${++n}`;
      pending.set(id, JSON.parse(request.body));
      const ws = [...server.clients].findLast((x) => x.readyState === 1);
      if (ws) give(ws, id, pending.get(id));
      return id;
    },
    /** Send what slack.press() made. Slack doesn't send a press again. */
    press(request) {
      const ws = [...server.clients].findLast((x) => x.readyState === 1);
      const id = `E${++n}`;
      pending.set(id, null);
      ws.send(JSON.stringify({ envelope_id: id, type: 'interactive', accepts_response_payload: true, payload: JSON.parse(new URLSearchParams(request.body).get('payload')) }));
      return id;
    },
    /** For createSlack({ fetch }) and inspectTokens(). */
    async fetch(url, init) {
      const method = url.replace('https://slack.com/api/', '');
      const answer = (x) => new Response(JSON.stringify(x), { headers: { 'x-oauth-scopes': slack.scopes.join(',') } });
      if (errors[method]) return answer({ ok: false, error: errors[method] });
      if (method === 'apps.connections.open') {
        if (init.headers.authorization !== `Bearer ${appToken}`) return answer({ ok: false, error: 'invalid_auth' });
        return answer({ ok: true, url: `ws://127.0.0.1:${server.address().port}/link/?ticket=secret` });
      }
      const real = await slack.fetch(url, init);
      if (method === 'auth.test') { const x = await real.json(); return answer(x.ok ? { ...x, bot_id: botId } : x); }
      if (method === 'bots.info' && init.headers.authorization === `Bearer ${slack.botToken}`) return answer({ ok: true, bot: { id: botId, app_id: slack.appId, name: 'Notes' } });
      return real;
    },
  };
  const give = (ws, id, payload) => { sent.push([id, payload.event_id]); ws.send(JSON.stringify({ envelope_id: id, type: 'events_api', accepts_response_payload: false, payload })); };
  return fake;
}
