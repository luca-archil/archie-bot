// Which outside tools can be offered here, from the settings: for machines.js, and for the gateway, whose form shows a bot's tools.
import { EVERYDAY, offered, toolsHere } from '@archie/connectors';

/** null: no relay. url null: there is one, without an address, so nobody has tools. */
export function relayOf(env, origin) {
  if (env.ARCHIE_RELAY !== 'on') return env.ARCHIE_RELAY === 'clean' ? { url: null } : null;
  return { url: /^(https:\/\/|http:\/\/127\.0\.0\.1:)/.test(origin ?? '') ? new URL('/relay/v1', origin).href : null };
}
// Weather, Wikipedia and films come from services that want a way to reach whoever asks. Unset: those aren't offered, and nothing is made up.
export const everydayOf = (env) => offered(env.ARCHIE_CONTACT || null);

/** For the gateway, which gets neither setting: from the one word its launcher gives it (deploy/start.js: forApp). Without one, no relay. */
export const toolsFrom = (word, origin) => toolsHere({
  relay: relayOf({ ARCHIE_RELAY: word === 'everyday' ? 'on' : word }, origin), everyday: word === 'everyday' ? EVERYDAY.filter((e) => !e.acts) : offered(null),
});
