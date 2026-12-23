/**
 * Whether bots may use their own Discord apps in this process. Two things, both needed: the release says so (ARCHIE_OWN_APPS=on), and
 * drop.js has proved that this program runs as its own user. Anything else is off: no app is taken, none connects, nothing is sent
 * through one. A token that was saved stays sealed where it is, and can still be removed.
 */
export const ownAppsOn = (env) => env.ARCHIE_OWN_APPS === 'on' && env.ARCHIE_ISOLATED === 'proven';
