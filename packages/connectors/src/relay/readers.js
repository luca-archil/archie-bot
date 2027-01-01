// Who reads what a bot answers in a channel, and what all of them can open anyway: that it looks up there without asking its owner (platform.js). Whatever can't be told is a no, and then the owner is asked.
//  - The channel or thread it answers in, and for a public thread in Discord the channel that is in. In Discord only when nobody there can be without "Read Message History": they would
//    see the answer, but not what was written before.
//  - Discord: the channels of that same server that everybody in it can see and read back in, and their public threads. Not those for adults only.
//  - Slack: the public channels, unless somebody in the channel it answers in is a guest or from another company. Those can't open every public channel.
import { PERMISSIONS } from '../actions/discord.js';
import { slackPublic } from '../actions/open.js';

const ROW = /^\d{15,20}$/;
const bit = (name) => 1n << BigInt(PERMISSIONS[name][0]);
const VIEW = bit('VIEW_CHANNEL');
const HISTORY = bit('READ_MESSAGE_HISTORY');
const READ = VIEW | HISTORY;
const CHANNELS = [0, 2, 4, 5, 13, 14, 15, 16];
const THREADS = [10, 11, 12];
const OPEN_THREADS = [10, 11];
const MOST_SEARCHED = 50; // channels one search goes through
const PAGES = 4; // of people, 500 each: in a workspace with more, nobody knows who is a guest

/** What a member may do in a channel, or in the server without one, by Discord's rules. */
export function permissionsOf(server, member, channel = null) {
  const ALL = (1n << 64n) - 1n;
  if (server.owner_id === member.user.id) return ALL;
  const roles = new Set([server.id, ...member.roles]);
  let may = server.roles.filter((r) => roles.has(r.id)).reduce((all, r) => all | BigInt(r.permissions), 0n);
  if (may & bit('ADMINISTRATOR')) return ALL;
  const own = channel?.permission_overwrites ?? [];
  for (const step of [own.filter((x) => x.id === server.id), own.filter((x) => x.id !== server.id && roles.has(x.id)), own.filter((x) => x.id === member.user.id)]) {
    may &= ~step.reduce((all, x) => all | BigInt(x.deny), 0n);
    may |= step.reduce((all, x) => all | BigInt(x.allow), 0n);
  }
  return may;
}
/** Can everybody in the server do this in this channel: somebody without any role can, and it is closed to no role and nobody by name. Threads and direct messages: no. roles: all of its server's, or null when they aren't known. */
const everybody = (may) => (server, roles) => (c) => Array.isArray(roles) && CHANNELS.includes(c?.type) && Array.isArray(c.permission_overwrites)
  && !c.permission_overwrites.some((x) => x.id !== server && (BigInt(x.deny ?? 0) & may) !== 0n)
  && (permissionsOf({ id: server, roles }, { user: { id: null }, roles: [] }, c) & may) === may;
export const everybodySees = everybody(VIEW);
const everybodyReads = (server, roles) => (c) => everybody(READ)(server, roles)(c) && c.nsfw !== true;

/** get(path): what Discord has there, or null. to: where it answers. Its threadId is a thread in that channel, or only the message it answers. */
async function inDiscord(get, { channelId, threadId = channelId, react }) {
  const channel = async (id) => { const c = ROW.test(id) ? await get(`/channels/${id}`) : null; return c?.id === id ? c : null; };
  const room = await channel(channelId);
  const server = ROW.test(room?.guild_id) ? room.guild_id : null;
  if (!server) return null;
  const thread = threadId === channelId ? null : await channel(threadId);
  if (!thread && threadId !== channelId && react?.channelId !== channelId) return null; // unless it is surely a message there, it may be a thread, and nobody knows which kind
  const at = thread ?? room;
  const above = THREADS.includes(at.type) ? await channel(at.parent_id) : at;
  // Who is in a private thread isn't for its channel to say, so that one counts only when it is open to everybody.
  const here = new Set(above && everybody(HISTORY)(server, await get(`/guilds/${server}/roles`))(above) ? [at.id, ...(at.type === 12 ? [] : [above.id])] : []);
  const open = async (c) => here.has(c?.id) || (c?.guild_id === server && everybodyReads(server, await get(`/guilds/${server}/roles`))(c));
  async function reads(id) {
    if (here.has(id)) return true;
    const c = await channel(id);
    if (c?.guild_id !== server) return false;
    return OPEN_THREADS.includes(c.type) ? open(await channel(c.parent_id)) : open(c);
  }
  return {
    server, reads,
    /** Those a search may go through, the one it answers in first, and whether there are more. */
    async searched(unless) {
      const all = await get(`/guilds/${server}/channels`);
      const ids = [...here];
      for (const c of Array.isArray(all) ? all : []) if (c.type !== 4 && !here.has(c.id) && await open({ guild_id: server, ...c })) ids.push(c.id);
      const may = ids.filter((id) => !unless(id));
      return { ids: may.slice(0, MOST_SEARCHED), more: may.length > MOST_SEARCHED };
    },
    /** What a search found, without what is in a private thread of one of those channels, and without how much there is: that counts those too. */
    async found(data) {
      if (!Array.isArray(data?.messages)) return Object.fromEntries(Object.entries(data ?? {}).filter(([k]) => ['message', 'code', 'retry_after'].includes(k)));
      const messages = [];
      for (const hit of data.messages) {
        const all = [];
        for (const m of Array.isArray(hit) ? hit : []) if (await reads(m?.channel_id)) all.push(m);
        if (all.length) messages.push(all);
      }
      return { messages };
    },
  };
}

/** get(method, fields): what Slack answers, or null. */
async function inSlack(get, room) {
  const info = async (id) => { const c = /^[CG][A-Z0-9]+$/.test(id) ? (await get('conversations.info', { channel: id }))?.channel : null; return c?.id === id ? c : null; };
  /** Only this one workspace's. */
  const closed = async () => { const c = await info(room); return !!c && c.is_ext_shared === false && !['is_shared', 'is_org_shared', 'is_pending_ext_shared'].some((k) => c[k] === true); };
  return {
    server: null,
    /** Is everybody who reads the answer a full member of this workspace? Asked before, and again before anything is passed on. */
    async members() {
      if (!await closed()) return false;
      const there = await get('conversations.members', { channel: room, limit: 1000 });
      if (!Array.isArray(there?.members) || !there.members.length || there.response_metadata?.next_cursor) return false;
      const full = new Set();
      for (let i = 0, cursor = ''; i < PAGES; i++) {
        const page = await get('users.list', { limit: 500, ...(cursor && { cursor }) });
        if (!Array.isArray(page?.members)) return false;
        for (const u of page.members) if (u.is_restricted !== true && u.is_ultra_restricted !== true && u.is_stranger !== true) full.add(u.id);
        cursor = page.response_metadata?.next_cursor;
        if (!cursor || there.members.every((id) => full.has(id))) break;
      }
      return there.members.every((id) => full.has(id));
    },
    reads: async (id) => id === room || (await closed() && slackPublic(await info(id))),
  };
}

/**
 * @param {'discord'|'slack'} service
 * @param {object|null} to   where it answers (grants.js)
 * @param {(...what: any[]) => Promise<any>} get   platform.js: reader
 * @returns {Promise<{ server: string|null, reads: (id: string) => Promise<boolean>, members?: () => Promise<boolean>, searched?: Function, found?: Function }|null>}   null: it answers somewhere else, or nobody knows who reads it
 */
export async function readersOf(service, to, get) {
  if (to?.surface !== service || typeof to.channelId !== 'string') return null;
  return service === 'discord' ? inDiscord(get, to) : inSlack(get, to.channelId);
}
