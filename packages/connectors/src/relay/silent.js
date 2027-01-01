// The channels a bot is silent in (quiet_channels, and with quiet_new every one that is new), for what it does in Discord and Slack with its own app from somewhere else (platform.js): nothing is read, changed or sent there,
// and what is there stays out of answers about more than one channel. While there is such a channel, anything whose channel can't be told is taken to be in it. Without one, nothing
// here looks anything up or changes anything.

const CHANNEL = Object.freeze({ discord: /channel(_ids?|s)$|^parent_id$/, slack: /channel(s|_ids?)?$/ });
const SLACK_ID = /^[CGDUW][A-Z0-9]+$/;
const SLACK_FILE = /^F[A-Z0-9]+$/;
// In a server's own settings these only point at a channel. A message may be an answer to one elsewhere, and a server's id can be that of its first channel.
const POINTS = new Set(['system_channel_id', 'rules_channel_id', 'public_updates_channel_id', 'safety_alerts_channel_id', 'afk_channel_id', 'widget_channel_id', 'message_reference', 'guild_id']);
// These look through every channel at once and say how much they found, which tells of a silent one too: only with the channels named. One that can't name any isn't done.
const EVERYWHERE = Object.freeze({ guild_search: 'channel_id', 'files.list': 'channel', 'files.remote.list': 'channel', 'reactions.list': null });
// These tell of channels in a way that only fits one that is known to be silent: a new one wouldn't be found in them.
const TELLS_NEW = new Set(['list_guild_audit_log_entries', 'list_guild_templates', 'get_guild_template']);
const THREADS = [10, 11, 12];
const NEVER = [1, 4]; // a direct message, and a category, where nothing is said
const MOST = 30; // channels looked up for one answer

const THERE = 'The user made you silent in that channel, so you can\'t read, change or send anything there.';
const NEW = 'You are silent in channels that are new until the user lets you speak there, and that is one. So you can\'t read, change or send anything there.';
const UNSURE = 'The user made you silent in some channels here, and it can\'t be told whether this is about one of them.';
const SCOPE = 'The user made you silent in some channels here, so this can\'t look through all of them at once.';
const LATER = 'The user made you silent in some channels here, and Slack would still send a planned message once you are silent there. So none can be planned in Slack: plan it here, as a schedule of your own.';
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
 * @param {string[]|null} [o.known]   when it is silent in new ones too: those that aren't. Any other is silent
 * @param {(...what: any[]) => Promise<any>} o.get   platform.js: reader. What the service has there, or null
 */
export function silentPlaces({ service, channels, known = null, get }) {
  const silent = new Set(channels);
  const old = known && new Set(known);
  const any = silent.size > 0 || old !== null;
  const discord = service === 'discord';
  const field = CHANNEL[service];

  /** Does it say anywhere that it is, or is in, one of these? */
  function within(v, ids) {
    if (typeof v === 'string') return ids.has(v);
    if (v === null || typeof v !== 'object') return false;
    if (Array.isArray(v)) return v.some((x) => within(x, ids));
    return Object.entries(v).some(([k, x]) => !(discord && POINTS.has(k)) && (ids.has(k) || within(x, ids)));
  }
  /** One of Discord's channels, as Discord describes it, that the user hasn't let the bot into. What it can't be told of counts as one. */
  const isNew = (c) => old !== null && !NEVER.includes(c.type) && !old.has(c.id) && !(THREADS.includes(c.type) && old.has(c.parent_id));
  /** A channel of Discord's, or a thread in one. 'new': as the user hasn't let the bot into it. null: not known. */
  const isSilent = async (id) => { const c = await get(`/channels/${id}`); return c?.id ? silent.has(c.id) || silent.has(c.parent_id) || (isNew(c) && 'new') : null; };
  const why = (is) => (is === 'new' ? NEW : is ? THERE : UNSURE);
  /** An id of a channel in Slack, in a field for one, that the user hasn't let the bot into. Direct messages have another letter. */
  const isNewId = (k, id) => old !== null && (k === 'id' || k === 'groups' || field.test(k)) && /^[CG][A-Z0-9]+$/.test(id) && !old.has(id);
  /** All of those in what Slack tells: also where they are the name of a field, and where only their look tells. */
  function newIn(v, k = '', found = new Set()) {
    if (typeof v === 'string') { if (isNewId(k, v) || (/^[CG](?=[A-Z]*\d)[A-Z0-9]{7,}$/.test(v) && isNewId('id', v))) found.add(v); }
    else if (Array.isArray(v)) for (const x of v) newIn(x, k, found);
    else if (v !== null && typeof v === 'object') for (const [name, x] of Object.entries(v)) { newIn(name, 'id', found); newIn(x, name, found); }
    return found;
  }

  return {
    /** Is it silent in this channel of Slack's, by its id? */
    inSlack: (id) => silent.has(id) || isNewId('id', id),

    /** Is there such a channel, or may there be? */
    any,

    /** Why this isn't done, in words for the bot, or null. */
    async refuses({ action, fields }) {
      if (!any) return null;
      if (old && TELLS_NEW.has(action)) return SCOPE;
      // Slack sends it by itself, and nobody looks at that moment whether the bot has become silent there. With a person nobody can make it silent.
      if (action === 'chat.scheduleMessage' && !/^[DU][A-Z0-9]+$/.test(fields.channel)) return LATER;
      if (Object.hasOwn(EVERYWHERE, action)) {
        const by = EVERYWHERE[action];
        if (!by) return SCOPE;
        if (each(fields[by]).next().done) return `${SCOPE} Say which in "${by}", by id.`;
      }
      for (const [k, text] of each(fields)) {
        if (discord) {
          if (k === 'guild_id') continue;
          if (silent.has(text.replace(/^0+/, ''))) return THERE;
          if (!field.test(k) && !(action === 'bulk_update_guild_channels' && k === 'id')) continue; // there each channel is only called "id"
          const is = await isSilent(encodeURIComponent(text));
          if (is !== false) return why(is);
        } else {
          const all = text.split(',').map((x) => x.trim());
          if (all.some((x) => silent.has(x))) return THERE;
          if (all.some((x) => isNewId(k, x))) return NEW;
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
          if (is !== false) return why(is);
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
        if (old && newIn(it).size) return NEW;
      }
      return (fields.external_id !== undefined || fields.file_comment !== undefined) && fields.file === undefined ? UNSURE : null;
    },

    /** An answer without what is in those channels. data: null when nothing of it may be told. some: was anything left out? */
    async without(data) {
      if (!any || data === null || typeof data !== 'object') return { data, some: false };
      const ids = new Set(silent);
      // A forwarded message holds a copy of what was said somewhere else, and only its message_reference says where. Without knowing that it may be told, the copy is left out.
      const copied = (v) => Array.isArray(v.message_snapshots) && v.message_snapshots.length > 0;
      const from = (v) => v.message_reference?.channel_id;
      const open = new Set(); // where such a copy may come from
      if (discord) {
        const origins = new Set();
        // Threads: those it describes itself, then those it only names.
        const told = new Set(silent);
        const named = new Set();
        // at: the field it stands in. Without known channels only what is surely one is looked at; with them also what may be one, as it would be new.
        (function walk(v, at) {
          if (typeof v === 'string') { if (at === 'channel_id' || (old && at !== 'parent_id' && field.test(at))) named.add(v); return; }
          if (v === null || typeof v !== 'object') return;
          if (Array.isArray(v)) { for (const x of v) walk(x, at); return; }
          const is = typeof v.id === 'string' && ((typeof v.type === 'number' && v.parent_id !== undefined) || (old && (field.test(at) || (typeof v.type === 'number' && typeof v.name === 'string' && !['channel_id', 'format_type'].some((k) => k in v)))));
          if (is) { told.add(v.id); if (silent.has(v.parent_id) || isNew(v)) ids.add(v.id); }
          if (copied(v) && typeof from(v) === 'string') origins.add(from(v));
          for (const [k, x] of Object.entries(v)) if (!POINTS.has(k)) walk(x, k);
        })(data, '');
        let n = 0;
        for (const id of origins) if (!silent.has(id) && (old?.has(id) || ((n += 1) <= MOST && await isSilent(id) === false))) open.add(id);
        for (const id of named) if (!told.has(id) && !old?.has(id) && ((n += 1) > MOST || await isSilent(id) !== false)) ids.add(id);
      } else if (old) for (const id of newIn(data)) ids.add(id);
      let some = false;
      const walk = (v) => {
        if (v === null || typeof v !== 'object') return v;
        if (!Array.isArray(v)) {
          const shut = discord && copied(v) && !open.has(from(v));
          some ||= shut;
          return Object.fromEntries(Object.entries(v).filter(([k]) => !shut || !['message_snapshots', 'message_reference'].includes(k)).map(([k, x]) => [k, walk(x)]));
        }
        return v.filter((x) => { const out = x !== null && typeof x === 'object' && within(x, ids); some ||= out; return !out; }).map(walk);
      };
      const rest = walk(data);
      return within(rest, ids) ? { data: null, some: true } : { data: rest, some };
    },
  };
}

/** Under every look while there is such a channel, whether or not anything was left out: otherwise it would tell that something there fits what was looked for. */
export const LEFT_OUT_THERE = 'The user made you silent in some channels here. What is, or may be, in one of them is never in this answer.';
