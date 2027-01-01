// The channels a bot is silent in (quiet_channels), for what it does in Discord and Slack with its own app from somewhere else (platform.js): nothing is read, changed or sent there,
// and what is there stays out of answers about more than one channel. While there is such a channel, anything whose channel can't be told is taken to be in it. Without one, nothing
// here looks anything up or changes anything.

const CHANNEL = Object.freeze({ discord: /channel(_ids?|s)$|^parent_id$/, slack: /channel(s|_ids?)?$/ });
const SLACK_ID = /^[CGDUW][A-Z0-9]+$/;
const SLACK_FILE = /^F[A-Z0-9]+$/;
// In a server's own settings these only point at a channel. A message may be an answer to one elsewhere, and a server's id can be that of its first channel.
const POINTS = new Set(['system_channel_id', 'rules_channel_id', 'public_updates_channel_id', 'safety_alerts_channel_id', 'afk_channel_id', 'widget_channel_id', 'message_reference', 'guild_id']);
// These look through every channel at once and say how much they found, which tells of a silent one too: only with the channels named. One that can't name any isn't done.
const EVERYWHERE = Object.freeze({ guild_search: 'channel_id', 'files.list': 'channel', 'files.remote.list': 'channel', 'reactions.list': null });
const MOST = 30; // channels looked up for one answer

const THERE = 'The user made you silent in that channel, so you can\'t read, change or send anything there.';
const UNSURE = 'The user made you silent in some channels here, and it can\'t be told whether this is about one of them.';
const SCOPE = 'The user made you silent in some channels here, so this can\'t look through all of them at once.';
const NAMED = 'The user made you silent in some channels here, so give a channel by its id.';

/** Every text and number in it, with the field it stands in; what is in a list stands in the list's. Slack takes lists and objects as text too. */
function* each(v, field = '') {
  if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
    let inside;
    try { inside = JSON.parse(v); } catch { /* only words */ }
    if (inside !== undefined) yield* each(inside, field);
  } else if (typeof v === 'string' || typeof v === 'number') yield [field, String(v)];
  else if (Array.isArray(v)) for (const x of v) yield* each(x, field);
  else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) yield* each(x, k);
}

/**
 * @param {object} o
 * @param {'discord'|'slack'} o.service
 * @param {string[]} o.channels   where the bot is silent
 * @param {(...what: any[]) => Promise<any>} o.get   platform.js: reader. What the service has there, or null
 */
export function silentPlaces({ service, channels, get }) {
  const silent = new Set(channels);
  const discord = service === 'discord';
  const field = CHANNEL[service];

  /** Does it say anywhere that it is, or is in, one of these? */
  function within(v, ids) {
    if (typeof v === 'string') return ids.has(v);
    if (v === null || typeof v !== 'object') return false;
    if (Array.isArray(v)) return v.some((x) => within(x, ids));
    return Object.entries(v).some(([k, x]) => !(discord && POINTS.has(k)) && (ids.has(k) || within(x, ids)));
  }
  /** A channel of Discord's, or a thread in one. null: not known. */
  const isSilent = async (id) => { const c = await get(`/channels/${id}`); return c?.id ? silent.has(c.id) || silent.has(c.parent_id) : null; };

  return {
    /** Why this isn't done, in words for the bot, or null. */
    async refuses({ action, fields }) {
      if (!silent.size) return null;
      if (Object.hasOwn(EVERYWHERE, action)) {
        const by = EVERYWHERE[action];
        if (!by) return SCOPE;
        if (each(fields[by]).next().done) return `${SCOPE} Say which in "${by}", by id.`;
      }
      for (const [k, text] of each(fields)) {
        if (discord) {
          if (k === 'guild_id') continue;
          if (silent.has(text.replace(/^0+/, ''))) return THERE;
          if (!field.test(k)) continue;
          const is = await isSilent(encodeURIComponent(text));
          if (is !== false) return is ? THERE : UNSURE;
        } else {
          const all = text.split(',').map((x) => x.trim());
          if (all.some((x) => silent.has(x))) return THERE;
          if (field.test(k) && !all.every((x) => SLACK_ID.test(x))) return NAMED; // a name would do for Slack
        }
      }
      // What is somewhere without saying where.
      if (discord) {
        const at = [fields.webhook_id && `/webhooks/${encodeURIComponent(fields.webhook_id)}`, action.includes('invite') && fields.code && `/invites/${encodeURIComponent(fields.code)}`,
          fields.guild_id && fields.guild_scheduled_event_id && `/guilds/${fields.guild_id}/scheduled-events/${fields.guild_scheduled_event_id}`].filter(Boolean);
        for (const path of at) {
          const it = await get(path);
          if (!it) return UNSURE;
          const id = it.channel_id ?? it.channel?.id;
          if (!id) continue; // an event elsewhere
          const is = await isSilent(id);
          if (is !== false) return is ? THERE : UNSURE;
        }
        return null;
      }
      // An invitation to share a channel names none, and a channel given with it isn't proof of which. Nor do a call, or a comment on a file.
      if (fields.invite_id !== undefined || action.startsWith('calls.') && fields.id !== undefined) return UNSURE;
      for (const k of ['file', 'canvas_id', 'list_id', 'copy_from_list_id', ...(action.startsWith('slackLists.') ? ['id'] : [])]) {
        if (typeof fields[k] !== 'string' || (k === 'id' && !SLACK_FILE.test(fields[k]))) continue;
        const it = (await get('files.info', { file: fields[k] }))?.file;
        if (!it) return UNSURE;
        if (within(it, silent)) return THERE;
      }
      return (fields.external_id !== undefined || fields.file_comment !== undefined) && fields.file === undefined ? UNSURE : null;
    },

    /** An answer without what is in those channels. data: null when nothing of it may be told. some: was anything left out? */
    async without(data) {
      if (!silent.size || data === null || typeof data !== 'object') return { data, some: false };
      const ids = new Set(silent);
      if (discord) {
        // Threads: those it describes itself, then those it only names.
        const known = new Set(silent);
        const named = new Set();
        (function walk(v) {
          if (v === null || typeof v !== 'object') return;
          if (!Array.isArray(v) && typeof v.id === 'string' && typeof v.type === 'number' && v.parent_id !== undefined) { known.add(v.id); if (silent.has(v.parent_id)) ids.add(v.id); }
          for (const [k, x] of Object.entries(v)) {
            if (k === 'channel_id' && typeof x === 'string') named.add(x);
            else if (!POINTS.has(k)) walk(x);
          }
        })(data);
        let n = 0;
        for (const id of named) if (!known.has(id) && ((n += 1) > MOST || await isSilent(id) !== false)) ids.add(id);
      }
      let some = false;
      const walk = (v) => {
        if (v === null || typeof v !== 'object') return v;
        if (!Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
        return v.filter((x) => { const out = x !== null && typeof x === 'object' && within(x, ids); some ||= out; return !out; }).map(walk);
      };
      const rest = walk(data);
      return within(rest, ids) ? { data: null, some: true } : { data: rest, some };
    },
  };
}

/** Under every look while there is such a channel, whether or not anything was left out: otherwise it would tell that something there fits what was looked for. */
export const LEFT_OUT_THERE = 'The user made you silent in some channels here. What is, or may be, in one of them is never in this answer.';
