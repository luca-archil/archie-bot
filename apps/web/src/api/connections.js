import { ToolError } from '@archie/connectors';
import { MachineLimitError } from '@archie/provision';
import { Refused } from '../onboarding.js';

/** The page knows the codes; anything else is a failure of ours. */
const asked = (work) => async (user, body, { connections, origin, claim }) => {
  if (!connections) throw new Refused('not_configured');
  try { return await work(connections, user.id, body, `${origin}/tools/callback`, claim) ?? { ok: true }; } catch (err) {
    // Taking a tool out of a paused machine wakes it. If it can't now, whatever wakes it next takes it out first.
    if (err instanceof MachineLimitError) throw Object.assign(new Refused('no_room'), { cause: err });
    throw err instanceof ToolError ? new Refused(err.code) : err;
  }
};

/** The person's outside tools, and which bots may use them. No answer ever has a key in it. @type {Record<string, import('@archie/core').ApiHandler>} */
export const connections = {
  'POST /api/connections/list': asked(async (c, user, _, redirectUri) => ({ open: await c.open(user), tools: await c.list(user), presets: c.presets(redirectUri), everyday: c.everyday(), acts: c.acts() })),
  'POST /api/connections': asked(async (c, user, { name, url, key, clientId, clientSecret, bot, was, onlyNew }, redirectUri, claim) => {
    const r = await c.add(user, { name, url, key, clientId, clientSecret, bot, was, onlyNew: onlyNew === true }, { redirectUri, claim });
    return r.signIn ? { signIn: r.signIn } : { tool: r };
  }),
  'POST /api/connections/picked': asked((c, user, { tool, was, bot }) => c.picked(user, { name: tool, was, bot })),
  'POST /api/connections/enable': asked((c, user, { name, bot, id, mark }) => c.allow(user, name, String(bot ?? ''), true, { mark: mark === undefined ? null : String(mark), botId: id === undefined ? null : String(id) })),
  'POST /api/connections/disable': asked((c, user, { name, bot }) => c.allow(user, name, String(bot ?? ''), false)),
  'POST /api/connections/remove': asked((c, user, { name }) => c.remove(user, name)),
};
