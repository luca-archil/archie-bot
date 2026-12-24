// Loaded into every process of the app before its own code (NODE_OPTIONS=--import). It changes where requests go
// and can slow down saving a key, nothing else, so the app runs unmodified:
//   - Slack, Discord and news.example.com (the page to watch) → E2E_PROVIDERS_URL/<host><path>
//   - Archil's SDK → E2E_ARCHIL_URL
//   - any other connection that leaves this machine is refused and reported, so a test can't reach a real service
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { registerHooks, syncBuiltinESMExports } from 'node:module';

// The two addresses come in the preload's own URL (?providers=&archil=), because the gateway's environment is an allowlist
// that has no room for them; the environment still works for a program that is started by hand.
const here = new URL(import.meta.url).searchParams;
const providers = here.get('providers') ?? process.env.E2E_PROVIDERS_URL;
const archil = here.get('archil') ?? process.env.E2E_ARCHIL_URL;
if (!providers || !archil) throw new Error('the e2e preload needs the providers and the archil addresses');

const realFetch = globalThis.fetch;
const redirected = (host) => ['slack.com', 'discord.com'].includes(host);
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!redirected(url.hostname)) return realFetch(input, init);
  const to = `${providers}/${url.hostname}${url.pathname}${url.search}`;
  return realFetch(input instanceof Request ? new Request(to, input) : to, init);
};

// Pages to watch are read with node:https, after looking the name up: only public addresses are allowed.
const PAGE = { host: 'news.example.com', address: '93.184.216.34', family: 4 };
// A person's outside tool (the tool relay's upstream): a public-looking name that really goes to the stand-in, with the method and body kept.
const TOOL = { host: 'tools.example.com', address: '93.184.216.35', family: 4 };
// The same stand-in under the address of a tool the relay may use.
const LINEAR = { ...TOOL, host: 'mcp.linear.app' };
const standIn = (name) => [PAGE, TOOL, LINEAR].find((h) => h.host === name.replace(/\.$/, ''));
const { lookup } = dns;
dns.lookup = async (name, options) => {
  const h = standIn(name);
  if (!h) return lookup(name, options);
  return options?.all ? [{ address: h.address, family: h.family }] : { address: h.address, family: h.family };
};
const { request } = https;
https.request = (url, options, done) => {
  if (!(url instanceof URL) || !standIn(url.hostname)) return request(url, options, done);
  return http.request(`${providers}/${url.hostname}${url.pathname}${url.search}`, { method: options.method, headers: options.headers, signal: options.signal }, done);
};

// A bot's own Slack app listens on an address that Slack gives it, wss://<name>.slack.com. The stand-in's has the port it listens on.
const secure = tls.connect;
tls.connect = (options, ...rest) => (String(options?.host).endsWith('.slack.com') ? net.connect({ host: '127.0.0.1', port: options.port }) : secure(options, ...rest));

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

// The key file (ARCHIE_VAULT_FILE), to see web and worker change it at the same moment: `<file>.trace` gets a line
// "<worker or other> <open or rename>" per step, and while `<file>.hold` is there, the worker stops between reading the
// file and putting the new one in place, for 8 seconds at most.
const vault = process.env.ARCHIE_VAULT_FILE;
const me = /apps\/worker\//.test(process.argv[1] ?? '') ? 'worker' : 'other';
const { open, rename } = fs.promises;
const trace = (what) => fs.appendFileSync(`${vault}.trace`, `${me} ${what}\n`);
fs.promises.open = (file, ...rest) => {
  if (file === `${vault}.lock`) trace('open');
  return open(file, ...rest);
};
fs.promises.rename = async (from, to) => {
  if (to === vault) {
    trace('rename');
    for (let i = 0; me === 'worker' && i < 80 && fs.existsSync(`${vault}.hold`); i += 1) await new Promise((r) => { setTimeout(r, 100); });
  }
  return rename(from, to);
};
syncBuiltinESMExports();
