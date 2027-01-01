// What of the outside tools this archie can offer. For connections.js, and for the gateway, whose form shows a bot's tools: it has these
// settings and never a key, a sign-in or a whole address.
import { lookUpHost } from './everyday.js';
import { limitOf } from './limits.js';
import { PRESETS } from './presets.js';

export const MAX_TOOLS = 8;
/** At the relay from the start: a yes from before counts for these, with or without bot_connections.with_approval (migration 0048). */
export const FROM_THE_START = Object.freeze(['mcp.linear.app', 'api.githubcopilot.com', 'mcp.notion.com']);

/**
 * @param {object} o
 * @param {{ url: string|null }|null} [o.relay]  as for createConnections
 * @param {object[]} [o.everyday]  everyday.js: offered
 */
export function toolsHere({ relay = null, everyday = [] } = {}) {
  /** Held to a list of calls, or answered by archie itself, and no relay here to do that: it can't be connected, and no bot gets it. */
  const offHere = (host) => (!relay?.url && !!limitOf(host)) || (lookUpHost(host) && !(relay?.url && everyday.some((e) => new URL(e.url).hostname === host)));
  const ready = [...(relay?.url ? everyday : []), ...PRESETS.filter((p) => p.how === 'open' && !offHere(new URL(p.url).hostname))]
    .map(({ name, label, url, about, sends, acts }) => ({ name, label, url: new URL(url).href, about, ...(sends ? { sends } : {}), ...(acts ? { acts } : {}) }));
  return {
    offHere,
    /** Every call goes through the relay. */
    relay: !!relay?.url,
    /** At the relay, and it has no address: nobody has tools. */
    off: !!relay && !relay.url,
    /** What takes no key and no sign-in, so it can be connected and turned on in one go. sends: a look-up of archie's own, and what goes where. acts: not a look-up, and only for a bot with its own app in that service (@archie/db: ownAppsOf). */
    ready,
    /** What takes a key, a sign-in or an app of their own, which are given on the private page only. how: key, sign_in or app. */
    connects: PRESETS.filter((p) => p.how !== 'open' && !offHere(new URL(p.url).hostname)).map(({ name, label, url, how }) => ({ name, label, host: new URL(url).hostname, how })),
    /** Does this yes count here? @param {{ host: string, approved: boolean }} t */
    counts: (t) => !relay?.url || t.approved || FROM_THE_START.includes(t.host),
  };
}
