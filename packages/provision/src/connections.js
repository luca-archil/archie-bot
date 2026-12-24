// A person's outside tools in their sandbox: the network rules that let them out and add their keys, and the mounts
// (sandbox/mount-tools) that make them folders. What is connected, and the keys, come from @archie/connectors.
import { assertId } from './names.js';

/** Where a bot finds its tools: /mcp/<bot>/<tool>/. Closed to other bots' runs (runtime-cc/src/settings.js). */
export const TOOLS_ROOT = '/mcp';
export const toolsPath = (botId) => `${TOOLS_ROOT}/${assertId('bot', botId)}`;
export const MOUNT_BIN = '/opt/archie/bin/mount-tools';

/** The policy with the tools' addresses opened, each with its key added on the way out. */
export function networkWithTools(network, rules = []) {
  if (!rules.length) return network;
  if (!network?.egress?.allow) throw new Error('tools need an egress policy');
  // Never an address the policy already has: a rule there would send the tool's key along with other requests.
  const taken = network.egress.allow.map((t) => (typeof t === 'string' ? t : t.target));
  const seen = new Set();
  for (const { host } of rules) {
    if (seen.has(host) || taken.some((t) => t === host || (t.startsWith('*.') && host.endsWith(t.slice(1))))) throw new Error(`a tool can't use ${host}`);
    seen.add(host);
  }
  return { ...network, egress: { ...network.egress,
    allow: [...network.egress.allow, ...rules.map(({ host, headers }) => (headers ? { target: host, transform: { headers } } : host))] } };
}

/**
 * Archil's own addresses for a sandbox's disks. It adds them by itself, last and as plain names, to the policy of a sandbox with
 * disks (seen on real Archil, Dec 24 2026). Its docs don't say so.
 */
export const DISK_HOSTS = Object.freeze(['mount.*.archil.com', 'data.*.archil.com']);

/**
 * Does the policy Archil says a sandbox has refuse what isn't named, open only what ours does, and add only the headers ours adds
 * there? For showing that a tool's key is gone. Archil may leave the values out, so they are not compared; an answer with
 * anything else in it, or in any other form, is a no. DISK_HOSTS are fine as plain names only, never with a header.
 */
export function opensOnly(ours, seen) {
  const none = (v) => v === null || v === undefined;
  const only = (o, keys) => typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k) || none(o[k]));
  const egress = seen?.egress;
  if (none(egress) || !only(egress, ['default', 'allow', 'deny', 'drain_on_pause']) || egress.default !== 'deny' || !Array.isArray(egress.allow)) return false;
  const names = (headers) => Object.keys(headers ?? {}).map((h) => h.toLowerCase());
  const known = new Map((ours?.egress?.allow ?? []).map((t) => (typeof t === 'string' ? [t, []] : [t.target, names(t.transform?.headers)])));
  return egress.allow.every((t) => {
    if (typeof t === 'string') return known.has(t) || DISK_HOSTS.includes(t);
    if (none(t) || !only(t, ['target', 'transform']) || !known.has(t.target)) return false;
    if (none(t.transform)) return true;
    if (!only(t.transform, ['headers'])) return false;
    return none(t.transform.headers) || (typeof t.transform.headers === 'object' && names(t.transform.headers).every((h) => known.get(t.target).includes(h)));
  });
}

/**
 * Names and addresses only: this is a command line inside the sandbox. grants: this bot's tools are at the relay, and
 * their grants follow on mount-tools' standard input (mountInput), where no other program can read them.
 */
export const mountArgv = (bots, botId, { grants = false } = {}) => [MOUNT_BIN, JSON.stringify({ bot: botId ?? null, ...(grants ? { grants: true } : {}),
  bots: Object.fromEntries(Object.entries(bots).map(([id, list]) => [assertId('bot', id), list.map(({ name, url }) => ({ name, url }))])) })];

/** @param {Record<string, string>} grants  tool name -> this run's grant for it */
export const mountInput = (grants) => `${JSON.stringify(grants)}\n`;
/** After a run: this bot's mounts, and the programs behind them that held its grants, are taken away. Other bots' stay. */
export const unmountArgv = (botId) => [MOUNT_BIN, JSON.stringify({ drop: assertId('bot', botId) })];

/** What mount-tools printed: which of the bot's tools couldn't be mounted. Throws unless it finished. */
export function readMounts(text, exitCode) {
  let r = null;
  try { r = JSON.parse(text); } catch { /* below */ }
  if (exitCode !== 0 || !Array.isArray(r?.failed)) throw new Error(`the tools couldn't be set up in the sandbox (exit ${exitCode})`);
  return r.failed.map(String);
}
