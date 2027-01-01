// The channels a bot's own Slack or Discord app is in, for its owner's page, and in which of them it stays silent (quiet_channels, packages/db/migrations/0090),
// or in every new one (quiet_new, 0093), or does less for others than elsewhere (channel_limits, 0097), or one of its rules doesn't go (rule_skips, 0098).
// Only channels its owner can see there too are ever named, asked of the service each time as that very person. Any other it is silent in is only counted.
// The shared archie is never looked at.
import { createHmac, randomBytes } from 'node:crypto';
import { holdOwnApp } from '@archie/db';
import { createDiscord } from '@archie/discord';
import { createSlack } from '@archie/slack';
import { ruleHearsAll } from '@archie/triggers';
import { appChannels } from './discord-apps.js';
import { Refused } from './onboarding.js';
import { platformApps } from './platform-apps.js';

const SERVICES = Object.freeze(['slack', 'discord']);
const MAX_SILENT = 500; // channels of one bot with a choice of their own, silent or not
const MAX_SKIPS = 500; // rules of one bot that are off in a channel, each channel counted
/** What can be chosen for a channel. usual: as everywhere. mentions, owner: see channel_limits. silent: nothing, for its owner neither. */
const CHOICES = Object.freeze(['usual', 'mentions', 'owner', 'silent']);
const LOOK_MS = 20_000; // for one service, however many questions that takes
const NAME_MAX = 100;
const isId = (s) => typeof s === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);
const named = (name, id) => [...String(name ?? '')].slice(0, NAME_MAX).join('').trim() || id;

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ get: (name: string) => Promise<string|null> }|null} o.vault   the one for own apps; null: there are none here
 * @param {(account: { surface: string, externalUserId: string }, db?: object) => boolean|Promise<boolean>} o.allowed   may this chat account use archie?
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
  const nothing = (state) => ({ state, gen: null, account: null, channels: [], more: false, lacks: [] });

  /**
   * What a service said is only used in here, where it still holds: nobody is taken off the list and no account is unlinked until this is over (both take that lock alone).
   * Its apps that work stay as they are too: no other one in its place, and the Slack switch for channels as it is. Whoever changes those doesn't take the bot's row for it.
   * The session comes first, then the apps, then the bot, as everywhere else (own-rules.js), so that two of these never wait for each other.
   * owner: also their own row, ahead of all that, for what takes it later on (rule_skip_add).
   */
  const settled = (userId, botId, claim, run, { owner = false } = {}) => db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint)");
    if (owner) await tx.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    const session = await claim?.(tx); // asking takes a while: they may have signed out
    for (const service of SERVICES) await holdOwnApp(tx, { userId, botId, service });
    await theirs(userId, botId, tx, 'FOR UPDATE'); // one at a time for a bot, and not for one that is being deleted
    const done = await run(tx);
    // All of that may have waited. A sign-out waits for this, but time doesn't: by the clock, and last, so that nothing is saved or told once their session is over.
    if (session?.expiresAt && !(await tx.query('SELECT $1::timestamptz > clock_timestamp() AS yes', [new Date(session.expiresAt)])).rows[0].yes) throw new Refused('signed_out');
    return done;
  });

  /** Their account there, if they may use archie with it. There is one per service at most. An account id means somebody else in another workspace; Discord has none. */
  async function accountOf(service, userId, app, tx = db) {
    const { rows: [one] } = await tx.query('SELECT external_user_id AS id FROM identities WHERE user_id = $1 AND surface = $2 AND workspace_id = $3', [userId, service, app.teamId ?? '']);
    return one && await allowed({ surface: service, externalUserId: one.id }, tx) === true ? one.id : null;
  }

  /** What is left of a look now: the same app, still let into channels, and asked with an account that is still theirs and still allowed. */
  async function left(tx, service, userId, botId, looked) {
    if (looked.state !== 'ok') return looked;
    const app = await platformApps({ db: tx, vault })(service, { userId, botId });
    if (app?.gen !== looked.gen) return nothing('failed');
    if (service === 'slack' && !await appChannels(tx, { botId, gen: app.gen })()) return nothing('dm');
    return await accountOf(service, userId, app, tx) === looked.account ? looked : nothing('account');
  }
  /** Where it is silent in new channels: the channels that aren't new, and since when. */
  const newIn = async (tx, botId, service) => (await tx.query('SELECT known, created_at::text AS since FROM quiet_new WHERE bot_id = $1 AND surface = $2', [botId, service])).rows[0];
  const notNew = (tx, botId, service, ids) => tx.query('UPDATE quiet_new SET known = known || ARRAY(SELECT x FROM unnest($3::text[]) x WHERE x <> ALL (known)) WHERE bot_id = $1 AND surface = $2', [botId, service, ids]);
  const silentIn = async (tx, botId, service) => (await tx.query('SELECT channel_id AS id FROM quiet_channels WHERE bot_id = $1 AND surface = $2', [botId, service])).rows.map((r) => r.id);
  /** Where it does less for others: channel -> what. */
  const limitsIn = async (tx, botId, service) => new Map((await tx.query('SELECT channel_id AS id, only_for FROM channel_limits WHERE bot_id = $1 AND surface = $2', [botId, service])).rows.map((r) => [r.id, r.only_for]));
  /** Its rules that can hear this service. first: what stands for a rule however often it is changed. skips: the channels here it is off in. offIn: in how many it is, on those it can hear: one that was changed to hear another service keeps what was chosen for the first. */
  const rulesOn = async (tx, botId, service) => (await tx.query(`SELECT t.id, t.enabled, t.spec, coalesce(t.first_id, t.id) AS first,
      ARRAY(SELECT channel_id FROM rule_skips s WHERE s.rule_id = coalesce(t.first_id, t.id) AND s.surface = $2) AS skips,
      (SELECT count(*)::int FROM rule_skips s WHERE s.rule_id = coalesce(t.first_id, t.id) AND s.surface = coalesce(t.spec->>'app', s.surface)) AS "offIn"
    FROM triggers t WHERE t.bot_id = $1 AND t.kind = 'rule' ORDER BY t.created_at, t.id`, [botId, service])).rows.filter(({ spec }) => !ruleHearsAll(spec) || spec.app === service);
  /** How many channels have a choice of their own, on both services. */
  const chosen = async (tx, botId) => (await tx.query('SELECT count(*)::int AS n FROM (SELECT surface, channel_id FROM quiet_channels WHERE bot_id = $1 UNION SELECT surface, channel_id FROM channel_limits WHERE bot_id = $1) c', [botId])).rows[0].n;
  // Stands for exactly those channels, and tells nothing of them: an id could be guessed from a plain hash. Good until the program starts anew.
  const key = randomBytes(32);
  const markOf = (userId, botId, service, gone) => createHmac('sha256', key).update(JSON.stringify([userId, botId, service, [...gone].sort()])).digest('base64url');
  const unseen = (quiet, channels) => quiet.filter((id) => !channels.some((c) => c.id === id));
  /** What the page shows of a service as it stands now. now: what left gives. 
   * listed stands for all of it: the app, its owner's account there, every channel, and where it is silent or does less, also in those not shown and since when in new ones. mark does so for forget, and a channel's own mark for what is chosen there, by that app and account. */
  async function view(tx, userId, botId, service, now) {
    const { state, more, lacks } = now;
    const [quiet, { known, since } = {}] = [await silentIn(tx, botId, service), await newIn(tx, botId, service)];
    const limits = await limitsIn(tx, botId, service);
    const rules = await rulesOn(tx, botId, service);
    const app = await platformApps({ db: tx, vault })(service, { userId, botId }); // not now.gen: that is only there where its channels could be looked for
    const channels = now.channels.map((c) => {
      const isNew = !!known && !known.includes(c.id);
      const silent = isNew || quiet.includes(c.id);
      const only = silent ? undefined : limits.get(c.id);
      const off = rules.filter((r) => r.skips.includes(c.id));
      return { ...c, silent, ...(isNew ? { isNew } : {}), ...(only ? { only } : {}), ...(off.length ? { rulesOff: off.map((r) => r.id) } : {}),
        mark: markOf(userId, botId, `channel ${service}`, [JSON.stringify([now.gen, now.account, c.id, silent ? 'silent' : only ?? 'usual', isNew && since, off.map((r) => r.first).sort()])]) };
    });
    const gone = unseen([...new Set([...quiet, ...limits.keys(), ...rules.flatMap((r) => r.skips)])], channels);
    const less = gone.filter((id) => !quiet.includes(id)).length;
    const all = JSON.stringify([state, app?.gen, now.account, more, since, [...known ?? []].sort(), [...quiet].sort(), channels.map((c) => c.id).sort(), [...limits].map((l) => l.join(' ')).sort(), rules.flatMap((r) => r.skips.map((id) => `${r.first} ${id}`)).sort()]);
    return { service, state, channels, ...(rules.length ? { rules: rules.map(({ id, enabled, spec, offIn }) => ({ id, enabled, spec, offIn })) } : {}), newSilent: !!known, ...(state === 'ok' ? { listed: markOf(userId, botId, `listed ${service}`, [all]) } : {}), hidden: gone.length, ...(less ? { less } : {}), ...(gone.length ? { mark: markOf(userId, botId, `not listed ${service}`, [all]) } : {}), more, lacks };
  }

  /**
   * What the bot planned in Slack itself (chat.scheduleMessage), which Slack sends whether or not the bot is silent there by then. Only looked for where it is silent somewhere.
   * Needs neither its owner's account nor channels: the app is asked about its own. all: null when it couldn't be asked.
   */
  async function planned(userId, botId) {
    const { silent, known } = await quietIn(db, botId);
    if (!vault || (!silent.length && !known)) return null;
    const app = await appOf('slack', { userId, botId });
    if (!app) return null; // without an app nothing can be asked or taken back
    try {
      const botToken = await app.token();
      if (!botToken) throw new Error('no token');
      const surface = slack({ appId: app.appId, teamId: app.teamId, botToken, own: { botId, userId, gen: app.gen, botUserId: app.botUserId, fence: app.fence } });
      const { found, more } = await inTime((o) => surface.planned(o));
      return { gen: app.gen, all: found, more, surface };
    } catch (err) {
      log('planned messages could not be listed', { bot: botId, why: err.fenced ? 'app changed' : String(err.message).slice(0, 200) });
      return { gen: app.gen, all: null };
    }
  }
  const quietIn = async (tx, botId) => (await tx.query(`SELECT ARRAY(SELECT channel_id FROM quiet_channels WHERE bot_id = $1 AND surface = 'slack') AS silent,
    (SELECT known FROM quiet_new WHERE bot_id = $1 AND surface = 'slack') AS known`, [botId])).rows[0];
  /** Those of them that are for a channel where it is silent now, as quiet_there has it. None of those channels is told, only how many messages. null: not known, also when the app is another by now. */
  async function waiting(tx, userId, botId, looked) {
    if (!looked) return [];
    const app = looked.all && await platformApps({ db: tx, vault })('slack', { userId, botId });
    const now = app && app.gen === looked.gen ? await app.goes() : null; // the app and the silence in one look
    if (!now) return null;
    const { silent, known } = now;
    return looked.all.filter(({ channelId: id }) => !id.startsWith('D') && (silent.includes(id) || (known && !known.includes(id))));
  }
  /** For the page. count: null when Slack didn't say. 0 with more: none among those looked through, but there are others. Nothing at all when there is nothing to say. */
  const told = (userId, botId, looked, those) => (those === null ? { planned: { count: null } } : !those.length ? (looked?.more ? { planned: { count: 0, more: true } } : {})
    : { planned: { count: those.length, more: looked.more, mark: markOf(userId, botId, `planned ${looked.gen}`, those.map((m) => `${m.channelId} ${m.id}`)) } });
  async function toldNow(userId, botId, claim) {
    const looked = await planned(userId, botId);
    return settled(userId, botId, claim, async (tx) => told(userId, botId, looked, await waiting(tx, userId, botId, looked)));
  }

  /** What the page gets once a change is saved: that service as it stands after Slack was asked, as the app, their account or the list may have changed while it was. */
  async function after(userId, botId, service, looked, claim) {
    const plans = service === 'slack' ? await planned(userId, botId) : null;
    return settled(userId, botId, claim, async (tx) => ({
      now: await view(tx, userId, botId, service, await left(tx, service, userId, botId, looked)),
      ...(service === 'slack' ? told(userId, botId, plans, await waiting(tx, userId, botId, plans)) : {}),
    }));
  }

  /** Runs look with what ends it, ahead of its next question, once it takes too long: last is asked before each one, check also after a wait. */
  async function inTime(look) {
    let over = false;
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => { over = true; no(new Error('took too long')); }, lookMs); });
    const go = async () => { if (over) throw new Error('took too long'); };
    try { return await Promise.race([look({ check: go, last: go }), late]); } finally { clearTimeout(timer); }
  }

  /**
   * What one service says. state: ok; none: no app of its own that works; dm: that app only answers in direct messages; account: its owner has no account there that the
   * app could look for; failed: it couldn't be asked.
   */
  async function look(service, userId, botId) {
    const app = vault ? await appOf(service, { userId, botId }) : null;
    if (!app) return nothing('none');
    const channels = service === 'slack' ? appChannels(db, { botId, gen: app.gen }) : undefined;
    if (channels && !await channels()) return nothing('dm');
    const account = await accountOf(service, userId, app);
    if (!account) return nothing('account');
    try {
      const botToken = await app.token();
      if (!botToken) throw new Error('no token');
      const surface = make[service]({ appId: app.appId, ...(app.teamId ? { teamId: app.teamId } : {}), botToken, own: { botId, userId, gen: app.gen, botUserId: app.botUserId, fence: app.fence, ...(channels ? { channels } : {}) } });
      const got = await inTime((o) => surface.channels({ surface: service, workspaceId: app.teamId ?? '', externalUserId: account, private: true }, o));
      return {
        state: 'ok', gen: app.gen, account, more: got.more,
        channels: got.channels.map((c) => ({ id: c.id, name: named(c.name, c.id), ...(c.place ? { place: c.place } : {}), private: c.private })),
        lacks: service === 'slack' ? [...got.lacks] : [], // what Discord lacks is for reading messages, not for this list
      };
    } catch (err) {
      log('channels could not be listed', { bot: botId, service, why: err.fenced ? 'app changed' : String(err.message).slice(0, 200) });
      return nothing('failed');
    }
  }

  return {
    /**
     * only: what it does there for others, if that is less than elsewhere (see CHOICES). A channel's mark: stands for that and the app and account it was seen with, for choose.
     * rules: those of its rules that can hear that service, as the page shows them, and in how many channels each is off, on both. A channel's rulesOff: the ids of those that are off there.
     * hidden: how many more channels of that service it is silent in or does less in, or has a rule off in (less: how many of them that is), which aren't on the list now. Which ones is not told: its owner may not be let into them any more.
     * mark: stands for those, for forget.
     * newSilent: is it silent in every channel that is new? Those among the channels here have isNew. listed: stands for all that is shown here, for silentInNew.
     * planned: messages that Slack will still send to channels where the bot is silent, and a mark for unplan (see told).
     * @returns {Promise<{ services: { service: string, state: string, channels: { id: string, name: string, place?: string, private: boolean, silent: boolean, isNew?: boolean, only?: 'mentions'|'owner', rulesOff?: string[], mark: string }[], rules?: { id: string, enabled: boolean, spec: object, offIn: number }[], newSilent: boolean, listed?: string, hidden: number, less?: number, mark?: string, more: boolean, lacks: string[], planned?: { count: number|null, more?: boolean, mark?: string } }[] }>}
     */
    async list(userId, botId, { claim } = {}) {
      await theirs(userId, botId);
      const [plans, ...looks] = await Promise.all([planned(userId, botId), ...SERVICES.map((service) => look(service, userId, botId))]);
      return settled(userId, botId, claim, async (tx) => {
        const services = [];
        for (const [i, service] of SERVICES.entries()) {
          const now = await left(tx, service, userId, botId, looks[i]);
          services.push({ ...await view(tx, userId, botId, service, now), ...(service === 'slack' ? told(userId, botId, plans, await waiting(tx, userId, botId, plans)) : {}) });
        }
        return { services };
      });
    },

    /**
     * Chooses what the bot does in a channel, from its next request on (see CHOICES). It can only be as everywhere or less. Only where the list shows that channel now: the name kept with it is what the
     * service calls it, never what the page sends. mark: that channel's, as the page showed it: its owner was asked, or not,
     * going by what was chosen there and by that app and account of theirs.
     * Throws Refused: no_such_bot, no_such_channel, channels_changed, too_many_silent.
     * Gives back that service as it stands then, as the page may have shown an older one (now), and what Slack will still send to where it is silent, as list does: looked up once this is saved, so that what was planned until then is in it (and platform.js: takenBack).
     */
    async choose(userId, { id: botId, service, channel, choice, mark }, { claim } = {}) {
      await theirs(userId, botId);
      if (!SERVICES.includes(service) || typeof channel !== 'string' || !/^[A-Z0-9]{1,40}$/.test(channel) || !CHOICES.includes(choice) || typeof mark !== 'string') throw new Refused('bad_request');
      const looked = await look(service, userId, botId);
      await settled(userId, botId, claim, async (tx) => {
        const c = (await view(tx, userId, botId, service, await left(tx, service, userId, botId, looked))).channels.find((one) => one.id === channel);
        if (!c) throw new Refused('no_such_channel');
        if (c.mark !== mark) throw new Refused('channels_changed');
        // One of the two at most, in one step: between them it would do as everywhere.
        for (const table of ['quiet_channels', 'channel_limits']) await tx.query(`DELETE FROM ${table} WHERE bot_id = $1 AND surface = $2 AND channel_id = $3`, [botId, service, channel]);
        if (choice !== 'silent') await notNew(tx, botId, service, [channel]);
        if (choice === 'usual') return;
        if (await chosen(tx, botId) >= MAX_SILENT) throw new Refused('too_many_silent');
        await (choice === 'silent' ? tx.query('INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, $2, $3, $4)', [botId, service, channel, c.name])
          : tx.query('INSERT INTO channel_limits (bot_id, surface, channel_id, name, only_for) VALUES ($1, $2, $3, $4, $5)', [botId, service, channel, c.name, choice]));
      });
      return after(userId, botId, service, looked, claim);
    },

    /**
     * Turns one of its rules off in a channel, from the next message on, or on there again. It can only keep a rule from going where it goes by itself. Only where the list shows that channel now,
     * as choose has it, mark too. rule: its id as it is now, so not one that was changed since. What waits by that rule from there is called off (rule_skip_add).
     * Gives back what choose does. Throws Refused: no_such_bot, no_such_channel, channels_changed, rule_gone, too_many_skips.
     */
    async ruleThere(userId, { id: botId, service, channel, rule, on, mark }, { claim } = {}) {
      await theirs(userId, botId);
      if (!SERVICES.includes(service) || typeof channel !== 'string' || !/^[A-Z0-9]{1,40}$/.test(channel) || !isId(rule) || typeof on !== 'boolean' || typeof mark !== 'string') throw new Refused('bad_request');
      const looked = await look(service, userId, botId);
      await settled(userId, botId, claim, async (tx) => {
        await tx.query("SELECT 1 FROM triggers WHERE bot_id = $1 AND id = $2 AND kind = 'rule' FOR UPDATE", [botId, rule]); // not deleted until this is saved
        const now = await view(tx, userId, botId, service, await left(tx, service, userId, botId, looked));
        const c = now.channels.find((one) => one.id === channel);
        if (!c) throw new Refused('no_such_channel');
        const r = (await rulesOn(tx, botId, service)).find((one) => one.id === rule);
        if (!r) throw new Refused('rule_gone');
        if (c.mark !== mark) throw new Refused('channels_changed');
        if (on !== r.skips.includes(channel)) return; // it is so already
        if (on) { await tx.query('DELETE FROM rule_skips WHERE rule_id = $1 AND surface = $2 AND channel_id = $3', [r.first, service, channel]); return; }
        if ((await tx.query('SELECT count(*)::int AS n FROM rule_skips WHERE bot_id = $1', [botId])).rows[0].n >= MAX_SKIPS) throw new Refused('too_many_skips');
        await tx.query('INSERT INTO rule_skips (rule_id, bot_id, surface, channel_id, name) VALUES ($1, $2, $3, $4, $5)', [r.first, botId, service, channel, c.name]);
      }, { owner: true });
      return after(userId, botId, service, looked, claim);
    },

    /**
     * Makes the bot silent in every channel of a service that isn't on the list now, or ends that. All must be as the page showed it (listed), so that no channel its owner
     * hasn't seen counts as known, and what they were told of the others still holds: those that are new and on the list stay silent one by one. Gives back what choose does.
     * Throws Refused: no_such_bot, channels_changed, too_many_silent.
     */
    async silentInNew(userId, { id: botId, service, silent, listed }, { claim } = {}) {
      await theirs(userId, botId);
      if (!SERVICES.includes(service) || typeof silent !== 'boolean' || typeof listed !== 'string') throw new Refused('bad_request');
      const looked = await look(service, userId, botId);
      await settled(userId, botId, claim, async (tx) => {
        const is = await left(tx, service, userId, botId, looked);
        const { state, channels, newSilent, listed: same } = await view(tx, userId, botId, service, is);
        if (state !== 'ok' || same !== listed || newSilent === silent) throw new Refused('channels_changed');
        if (silent) {
          await tx.query('INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, $2, $3)', [botId, service, channels.map((c) => c.id)]);
          return;
        }
        const quiet = await silentIn(tx, botId, service);
        const fresh = channels.filter((c) => c.isNew && !quiet.includes(c.id));
        // Instead of a choice they may have from before, as a channel has one at most.
        await tx.query('DELETE FROM channel_limits WHERE bot_id = $1 AND surface = $2 AND channel_id = ANY ($3)', [botId, service, fresh.map((c) => c.id)]);
        if (fresh.length && await chosen(tx, botId) + fresh.length > MAX_SILENT) throw new Refused('too_many_silent');
        await tx.query('INSERT INTO quiet_channels (bot_id, surface, channel_id, name) SELECT $1, $2, * FROM unnest($3::text[], $4::text[])', [botId, service, fresh.map((c) => c.id), fresh.map((c) => c.name)]);
        await tx.query('DELETE FROM quiet_new WHERE bot_id = $1 AND surface = $2', [botId, service]);
      });
      return after(userId, botId, service, looked, claim);
    },

    /**
     * Takes back what the bot planned in Slack for channels where it is silent, only if those are the very messages the page counted (mark). Who asked, the app and the silence there are looked
     * at again right before each request. cancelled: how many Slack said are gone, of how many; the others may have been sent, or still will be. And what is left, as list does.
     * Slack keeps one that goes out within a minute. Throws Refused: no_such_bot, planned_changed, signed_out.
     */
    async unplan(userId, { id: botId, mark }, { claim } = {}) {
      await theirs(userId, botId);
      if (typeof mark !== 'string') throw new Refused('bad_request');
      const looked = await planned(userId, botId);
      const those = await settled(userId, botId, claim, async (tx) => {
        const now = await waiting(tx, userId, botId, looked);
        if (!now?.length || told(userId, botId, looked, now).planned.mark !== mark) throw new Refused('planned_changed');
        return now;
      });
      let cancelled = 0;
      await inTime(async (o) => {
        for (const m of those) {
          const last = async () => {
            const same = await settled(userId, botId, claim, (tx) => waiting(tx, userId, botId, { ...looked, all: [m] }));
            if (!same) throw new Error('app changed');
            if (!same.length) throw Object.assign(new Error('not silent there any more'), { refused: true });
            await o.last();
          };
          await looked.surface.unplan(m, { ...o, last }).then(() => { cancelled += 1; }, (err) => { if (!err.refused) throw err; });
        }
      }).catch((err) => log('planned messages could not be taken back', { bot: botId, why: String(err.message).slice(0, 200) }));
      const done = { cancelled, of: those.length }; // one still on its way when the time was up isn't counted
      return { ...done, ...await toldNow(userId, botId, claim) };
    },

    /**
     * Makes it do as everywhere in every channel of a service that isn't on the list now, without telling which those are. Only if all is as it was when the page counted them (mark),
     * and not while the service can't be asked, as then none is on the list. Gives back what choose does. Throws Refused: no_such_bot, channels_changed.
     */
    async forget(userId, { id: botId, service, mark }, { claim } = {}) {
      await theirs(userId, botId);
      if (!SERVICES.includes(service) || typeof mark !== 'string') throw new Refused('bad_request');
      const looked = await look(service, userId, botId);
      await settled(userId, botId, claim, async (tx) => {
        const is = await left(tx, service, userId, botId, looked);
        const rules = await rulesOn(tx, botId, service);
        const quiet = await silentIn(tx, botId, service);
        const gone = unseen([...quiet, ...(await limitsIn(tx, botId, service)).keys(), ...rules.flatMap((r) => r.skips)], is.channels);
        if (is.state === 'failed' || !gone.length || (await view(tx, userId, botId, service, is)).mark !== mark) throw new Refused('channels_changed');
        for (const table of ['quiet_channels', 'channel_limits']) await tx.query(`DELETE FROM ${table} WHERE bot_id = $1 AND surface = $2 AND channel_id = ANY ($3)`, [botId, service, gone]);
        // Only those the mark stands for: not those of a rule that hears another service now.
        await tx.query('DELETE FROM rule_skips WHERE rule_id = ANY ($1::uuid[]) AND surface = $2 AND channel_id = ANY ($3)', [rules.map((r) => r.first), service, gone]);
        // Silent in new channels still holds for those it only did less in, or had a rule off in: nobody was asked about that.
        await notNew(tx, botId, service, gone.filter((id) => quiet.includes(id)));
      });
      return after(userId, botId, service, looked, claim);
    },
  };
}
