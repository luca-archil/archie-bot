// Which channels a bot with its own app is in, and where it stays silent: see own-channels.js.
import { Refused } from '../onboarding.js';

const ready = (ownChannels) => { if (!ownChannels) throw new Refused('not_configured'); return ownChannels; };

export const channels = {
  'POST /api/bots/channels': async (user, { id }, { ownChannels, claim }) => ready(ownChannels).list(user.id, id, { claim }),
  'POST /api/bots/channels/silent': async (user, { id, service, channel, silent }, { ownChannels, claim }) => {
    return { ok: true, ...await ready(ownChannels).silent(user.id, { id, service, channel, silent }, { claim }) };
  },
  'POST /api/bots/channels/new': async (user, { id, service, silent, listed }, { ownChannels, claim }) => ({ ok: true, ...await ready(ownChannels).silentInNew(user.id, { id, service, silent, listed }, { claim }) }),
  'POST /api/bots/channels/unplan': async (user, { id, mark }, { ownChannels, claim }) => ({ ok: true, ...await ready(ownChannels).unplan(user.id, { id, mark }, { claim }) }),
  'POST /api/bots/channels/forget': async (user, { id, service, mark }, { ownChannels, claim }) => ({ ok: true, ...await ready(ownChannels).forget(user.id, { id, service, mark }, { claim }) }),
};
