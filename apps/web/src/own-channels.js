// The channels a bot's own Slack or Discord app is in, for its owner's page, and in which of them it stays silent (quiet_channels, packages/db/migrations/0090).
// Only channels its owner can see there too are ever named, asked of the service each time as that very person. The shared archie is never looked at.
import { createDiscord } from '@archie/discord';
import { createSlack } from '@archie/slack';
import { appChannels } from './discord-apps.js';
import { Refused } from './onboarding.js';
import { platformApps } from './platform-apps.js';

const SERVICES = Object.freeze(['slack', 'discord']);
const MAX_SILENT = 500; // channels of one bot
const LOOK_MS = 20_000; // for one service, however many questions that takes
const NAME_MAX = 100;
const isId = (s) => typeof s === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);
const named = (name, id) => [...String(name ?? '')].slice(0, NAME_MAX).join('').trim() || id;

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ get: (name: string) => Promise<string|null> }|null} o.vault   the one for own apps; null: there are none here
 * @param {(account: { surface: string, externalUserId: string }) => boolean|Promise<boolean>} o.allowed   may this chat account use archie?
 * @param {(event: string, fields?: object) => void} [o.log]
 * @param {typeof createSlack} [o.slack]   for tests
 * @param {typeof createDiscord} [o.discord]
 */
export function createOwnChannels({ db, vault, allowed, log = () => {}, slack = createSlack, discord = createDiscord, lookMs = LOOK_MS }) {
  const make = { slack, discord };
  const appOf = platformApps({ db, vault });

  /** The bot, if it is theirs and there: nothing is told or saved about any other. */
  async function theirs(userId, botId, tx = db, lock = '') {
    if (!isId(botId)) throw new Refused('no_such_bot');
    const { rows } = await tx.query(`SELECT 1 FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL ${lock}`, [botId, userId]);
    if (!rows.length) throw new Refused('no_such_bot');
  }
  const silentIn = async (botId) => (await db.query('SELECT surface, channel_id AS id, name FROM quiet_channels WHERE bot_id = $1 ORDER BY name, channel_id', [botId])).rows;

  /** Runs look with a check that ends it, ahead of its next question, once it takes too long. */
  async function inTime(look) {
    let over = false;
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => { over = true; no(new Error('took too long')); }, lookMs); });
    try { return await Promise.race([look({ check: async () => { if (over) throw new Error('took too long'); } }), late]); } finally { clearTimeout(timer); }
  }

  /**
   * What one service says. state: ok; none: no app of its own that works; dm: that app only answers in direct messages; account: its owner has no account there that the
   * app could look for; failed: it couldn't be asked.
   */
  async function look(service, userId, botId) {
    const nothing = (state) => ({ state, gen: null, channels: [], more: false, lacks: [] });
    const app = vault ? await appOf(service, { userId, botId }) : null;
    if (!app) return nothing('none');
    const channels = service === 'slack' ? appChannels(db, { botId, gen: app.gen }) : undefined;
    if (channels && !await channels()) return nothing('dm');
    // An account id means somebody else in another workspace. Discord has none.
    const { rows: accounts } = await db.query('SELECT external_user_id AS id FROM identities WHERE user_id = $1 AND surface = $2 AND workspace_id = $3 ORDER BY created_at, id', [userId, service, app.teamId ?? '']);
    const mine = [];
    for (const { id } of accounts) if (await allowed({ surface: service, externalUserId: id }) === true) mine.push(id);
    if (!mine.length) return nothing('account');
    try {
      const botToken = await app.token();
      if (!botToken) throw new Error('no token');
      const surface = make[service]({ appId: app.appId, ...(app.teamId ? { teamId: app.teamId } : {}), botToken, own: { botId, userId, gen: app.gen, botUserId: app.botUserId, fence: app.fence, ...(channels ? { channels } : {}) } });
      const found = new Map();
      const lacks = new Set();
      let more = false;
      await inTime(async (o) => {
        for (const externalUserId of mine) {
          const got = await surface.channels({ surface: service, workspaceId: app.teamId ?? '', externalUserId, private: true }, o);
          for (const c of got.channels) found.set(c.id, { id: c.id, name: named(c.name, c.id), ...(c.place ? { place: c.place } : {}), private: c.private });
          if (service === 'slack') for (const scope of got.lacks) lacks.add(scope); // what Discord lacks is for reading messages, not for this list
          more ||= got.more;
        }
      });
      return { state: 'ok', gen: app.gen, channels: [...found.values()], more, lacks: [...lacks] };
    } catch (err) {
      log('channels could not be listed', { bot: botId, service, why: err.fenced ? 'app changed' : String(err.message).slice(0, 200) });
      return nothing('failed');
    }
  }

  return {
    /** @returns {Promise<{ services: { service: string, state: string, channels: { id: string, name: string, place?: string, private?: boolean, silent: boolean, seen: boolean }[], more: boolean, lacks: string[] }[] }>} seen: false for one it is silent in that isn't on the list now */
    async list(userId, botId, { claim } = {}) {
      await theirs(userId, botId);
      const looks = await Promise.all(SERVICES.map((service) => look(service, userId, botId)));
      await claim?.(); // asking takes a while: they may have signed out
      await theirs(userId, botId);
      const silent = await silentIn(botId);
      return { services: SERVICES.map((service, i) => {
        const { state, channels, more, lacks } = looks[i];
        const quiet = new Map(silent.filter((q) => q.surface === service).map((q) => [q.id, q.name]));
        const gone = [...quiet].filter(([id]) => !channels.some((c) => c.id === id)).map(([id, name]) => ({ id, name, silent: true, seen: false }));
        return { service, state, channels: [...channels.map((c) => ({ ...c, silent: quiet.has(c.id), seen: true })), ...gone], more, lacks };
      }) };
    },

    /**
     * Makes the bot silent in a channel, from its next request on, or ends that. Silent only where the list shows that channel now: the name kept with it is what the
     * service calls it, never what the page sends. Throws Refused: no_such_bot, no_such_channel, too_many_silent.
     */
    async silent(userId, { id: botId, service, channel, silent }, { claim } = {}) {
      await theirs(userId, botId);
      if (!SERVICES.includes(service) || typeof channel !== 'string' || !/^[A-Z0-9]{1,40}$/.test(channel) || typeof silent !== 'boolean') throw new Refused('bad_request');
      if (!silent) {
        await db.transaction(async (tx) => {
          await theirs(userId, botId, tx, 'FOR UPDATE');
          await tx.query('DELETE FROM quiet_channels WHERE bot_id = $1 AND surface = $2 AND channel_id = $3', [botId, service, channel]);
          await claim?.(tx);
        });
        return;
      }
      const { gen, channels } = await look(service, userId, botId);
      const c = channels.find((one) => one.id === channel);
      if (!c) throw new Refused('no_such_channel');
      await db.transaction(async (tx) => {
        await theirs(userId, botId, tx, 'FOR UPDATE'); // one at a time for a bot, and not for one that is being deleted
        if ((await platformApps({ db: tx, vault })(service, { userId, botId }))?.gen !== gen) throw new Refused('no_such_channel'); // the list was another app's
        const { rows: [{ n, there }] } = await tx.query('SELECT count(*)::int AS n, coalesce(bool_or(surface = $2 AND channel_id = $3), false) AS there FROM quiet_channels WHERE bot_id = $1', [botId, service, channel]);
        if (!there && n >= MAX_SILENT) throw new Refused('too_many_silent');
        if (!there) await tx.query('INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, $2, $3, $4)', [botId, service, channel, c.name]);
        await claim?.(tx);
      });
    },
  };
}
