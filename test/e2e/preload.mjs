// Loaded into every process of the app before its own code (NODE_OPTIONS=--import). It changes where requests go,
// nothing else, so the app runs unmodified:
//   - Slack, Discord and *.e2e.test (pages to watch) → E2E_PROVIDERS_URL/<host><path>
//   - Archil's SDK → E2E_ARCHIL_URL
//   - any other connection that leaves this machine is refused and reported, so a test can't reach a real service
import net from 'node:net';
import { registerHooks } from 'node:module';

const { E2E_PROVIDERS_URL: providers, E2E_ARCHIL_URL: archil } = process.env;
if (!providers || !archil) throw new Error('the e2e preload needs E2E_PROVIDERS_URL and E2E_ARCHIL_URL');

const realFetch = globalThis.fetch;
const redirected = (host) => ['slack.com', 'discord.com'].includes(host) || host.endsWith('.e2e.test');
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!redirected(url.hostname)) return realFetch(input, init);
  const to = `${providers}/${url.hostname}${url.pathname}${url.search}`;
  return realFetch(input instanceof Request ? new Request(to, input) : to, init);
};

// The SDK has its addresses built in. If a later version keeps them elsewhere, the guard below stops it.
registerHooks({
  load(url, context, next) {
    const r = next(url, context);
    if (!url.includes('/node_modules/disk/dist/') || !r.source) return r;
    const source = typeof r.source === 'string' ? r.source : Buffer.from(r.source).toString('utf8');
    return { ...r, source: source.replace(/https:\/\/control\.[a-z0-9.-]+\.archil\.com/g, archil) };
  },
});

const LOOPBACK = /^(localhost|127(\.\d+){3}|::1|\[::1\])$/;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]; // Node passes its own already sorted-out arguments as an array
  const host = typeof first === 'object' && first !== null ? (first.path ? 'localhost' : first.host ?? 'localhost')
    : typeof args[1] === 'string' ? args[1] : 'localhost';
  if (!LOOPBACK.test(host)) {
    console.error(`e2e: refused a connection to ${host}`);
    process.nextTick(() => this.destroy(new Error(`e2e: refused a connection to ${host}`)));
    return this;
  }
  return connect.apply(this, args);
};
