// Which channels a bot with its own app is in, and where it stays silent: see own-channels.js.
import { Refused } from '../onboarding.js';

const ready = (ownChannels) => { if (!ownChannels) throw new Refused('not_configured'); return ownChannels; };

export const channels = {
  'POST /api/bots/channels': async (user, { id }, { ownChannels, claim }) => ready(ownChannels).list(user.id, id, { claim }),
  'POST /api/bots/channels/silent': async (user, { id, service, channel, silent }, { ownChannels, claim }) => {
    await ready(ownChannels).silent(user.id, { id, service, channel, silent }, { claim });
    return { ok: true };
  },
  'POST /api/bots/channels/forget': async (user, { id, service, hidden }, { ownChannels, claim }) => {
    await ready(ownChannels).forget(user.id, { id, service, hidden }, { claim });
    return { ok: true };
  },
};
