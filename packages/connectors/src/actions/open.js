// The names and ids a bot may look up where others can read its answer, without a card each: what it takes to find out which server, channel, role or person a request means. Of each only the
// fields here get through, names and ids for the most part. Nothing anybody wrote, no mail addresses, and no channel that not everybody in the server or workspace can open.
// When nobody is asked at all, and when once for the whole answer, is in platform.js. Any other look-up, and the rest of these, asks each time.
const plain = (v) => ['string', 'number', 'boolean'].includes(typeof v);
const pick = (...keys) => (o) => Object.fromEntries(keys.filter((k) => plain(o?.[k])).map((k) => [k, o[k]]));
const listOf = (one) => (v) => (Array.isArray(v) ? v.map(one) : null);
const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

const person = pick('id', 'username', 'global_name', 'bot');
const member = (m) => ({ user: person(m?.user), ...pick('nick')(m), roles: ids(m?.roles) });
const role = pick('id', 'name', 'position', 'managed');
const channel = pick('id', 'name', 'type', 'guild_id');
/** Each with the category it is in, if that is one everybody sees too. */
const channels = (all) => all.map((c) => ({ ...channel(c), ...(all.some((x) => x.id === c.parent_id) && { parent_id: c.parent_id }) }));

const slackPerson = (u) => ({ ...pick('id', 'name', 'real_name', 'deleted', 'is_bot')(u), ...pick('display_name')(u?.profile) });
const slackChannel = pick('id', 'name', 'is_archived');
/** Said outright, both: whatever Slack leaves out counts as private. */
export const slackPublic = (c) => c?.is_channel === true && c.is_private === false && c.is_im !== true && c.is_mpim !== true;
/** With where the next page starts. */
const page = (key, of) => (v) => (Array.isArray(v?.[key]) ? { [key]: of(v[key]), ...(plain(v.response_metadata?.next_cursor) && { next_cursor: v.response_metadata.next_cursor }) } : null);

/** Each: (the answer, may everybody see this channel?) -> what of it gets through, or null for nothing. */
const OPEN = Object.freeze({
  discord: {
    list_my_guilds: listOf(pick('id', 'name')),
    get_guild: pick('id', 'name'),
    list_guild_channels: (v, seen) => (Array.isArray(v) ? channels(v.filter(seen)) : null),
    get_channel: (v, seen) => (seen(v) ? channel(v) : null),
    list_guild_roles: listOf(role),
    get_guild_role: role,
    list_guild_members: listOf(member),
    search_guild_members: listOf(member),
    get_guild_member: member,
    get_user: person,
    get_my_user: person,
    list_guild_emojis: listOf(pick('id', 'name', 'animated')),
  },
  slack: {
    'conversations.list': page('channels', (all) => all.filter(slackPublic).map(slackChannel)),
    'conversations.info': (v) => (slackPublic(v?.channel) ? { channel: slackChannel(v.channel) } : null),
    'users.list': page('members', (all) => all.map(slackPerson)),
    'users.info': (v) => (v?.user ? { user: slackPerson(v.user) } : null),
    'usergroups.list': page('usergroups', (all) => all.map(pick('id', 'name', 'handle'))),
    'usergroups.users.list': (v) => (Array.isArray(v?.users) ? { users: ids(v.users) } : null),
  },
});

export const isOpen = (service, id) => Object.hasOwn(OPEN[service], id);
/** What everybody may read of an answer. seen: can everybody in the server see this channel of Discord's? */
export const openly = (service, id, data, seen = () => false) => (data === null || typeof data !== 'object' ? null : OPEN[service][id](data, seen));
/** Does this look at channels of Discord's, so that somebody has to say which ones everybody sees? */
export const ofChannels = (service, id) => service === 'discord' && ['list_guild_channels', 'get_channel'].includes(id);

// What is in one channel: its messages, and in Slack who is in it. In each of these fields stands which one. Everything in it is passed on, and nobody is asked, where everybody who reads the
// answer can open that channel anyway: whether they can is in ../relay/readers.js.
const INSIDE = Object.freeze({
  discord: { list_messages: 'channel_id', get_message: 'channel_id', list_pins: 'channel_id', guild_search: 'channel_id' },
  slack: { 'conversations.history': 'channel', 'conversations.replies': 'channel', 'conversations.members': 'channel', 'pins.list': 'channel' },
});
/** The field that says which channel this looks into, or null. */
export const inside = (service, id) => (Object.hasOwn(INSIDE[service], id) ? INSIDE[service][id] : null);
