import { dbError, GUEST_LIMITS, isDefaultPicture } from '@archie/db';
// Bots with their own Discord app: one live connection each, started and stopped as tokens are added, changed or removed,
// without restarting the gateway. Each app's surface is put in `surfaces` under discord:<app id>, which is where the router
// and a message's `via` look for it. The tokens are read here from the vault, read only, and go nowhere else.
import { createDiscord, tokenName } from '@archie/discord';
import { appFence } from '@archie/web';
import { liveSession } from './live-session.js';
import { createRules } from './rules.js';
import { listener } from './server.js';

const RETRY_MS = 10 * 60_000; // before the name or picture of an app is tried again after Discord said no
const WAIT_MS = 5_000; // before an app whose token copy is not there yet is tried again
const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000]; // before an app that would not start is tried again
const ASK_MS = 60_000; // before Discord is asked again whether an app may have the words of every message
const NOT_ALLOWED = 4014; // Discord's answer to an app that asks for something its owner hasn't switched on
const REST_MS = 10_000; // after asking for a look at a conversation, more messages there don't ask again
const MAX_APPS = 200; // at most this many connections from one gateway

const BROKEN_TEXT = (name) => `The Discord app of your bot ${name} stopped working: Discord no longer accepts its token. Open the bot's page on archie web and paste a new token. Until then it can't hear you.`;

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ get: (name: string) => Promise<string|null> }|null} o.vault   the Discord vault, read only
 * @param {Record<string, object>} o.surfaces   shared with the router: apps are added and removed here
 * @param {(incoming: object) => Promise<object>} o.route
 * @param {(event: string, fields?: object) => void} o.log
 * @param {number} [o.pollMs]
 * @param {typeof createDiscord} [o.make]
 * @param {() => number} [o.now]
 * @returns {{ tick: () => Promise<void>, stop: () => Promise<void> }}   tick: look now; stop: close everything and stop looking
 */
export function manageOwnApps({ db, vault, surfaces, route, log, allowed = () => false, pollMs = 15_000, make = createDiscord, now = Date.now, fetch }) {
  const running = new Map(); // bot id -> { version, appId, stop }
  const waiting = new Map(); // bot id -> when the profile may be tried again
  const tried = new Map(); // bot id -> the last name and picture asked for: not asked again until they change
  const hear = listener(route, log);
  const rules = createRules({ db, log });
  const failed = new Map(); // bot id -> { n, at }: apps that would not start, so they are not tried at every look
  let timer = null;
  let ticking = null;
  let closed = false;

  async function tellOwner(userId, name) {
    const [who] = (await db.query("SELECT external_user_id FROM identities WHERE user_id = $1 AND surface = 'discord' ORDER BY created_at LIMIT 1", [userId])).rows;
    if (!who || !surfaces.discord) return;
    const to = { surface: 'discord', externalUserId: who.external_user_id };
    const check = async () => { if (!await allowed(to)) throw new Error('not invited'); };
    await check();
    await surfaces.discord.dm(to, BROKEN_TEXT(name), { check });
  }
  /** The token stopped working. Said on the page, and once by direct message from the shared archie. */
  async function broken(row) {
    const { rows } = await db.query('SELECT discord_app_mark_broken($1, $2) AS user_id', [row.bot_id, row.version]);
    log('discord app token no longer works', { bot: row.bot_id });
    if (running.get(row.bot_id)?.version === row.version) await close(row.bot_id, { forget: true });
    if (!rows.length) return;
    const told = await db.query('SELECT discord_app_mark_told($1, $2) AS user_id', [row.bot_id, row.version]);
    if (told.rows.length) await tellOwner(rows[0].user_id, row.name).catch((err) => log('could not tell the owner', dbError(err)));
  }
  /** A connection that is sent every message's words is another one to Discord, which goes on with what the first was asked for. */
  const sessionId = (appId, gen, words = false) => `discord:${appId}#${gen}${words ? '+words' : ''}`;
  const noWords = new Map(); // bot -> until when Discord isn't asked again whether it may have them
  async function close(botId, { forget = false } = {}) {
    const one = running.get(botId);
    if (!one) return;
    running.delete(botId);
    if (surfaces[`discord:${one.appId}`] === one.surface) delete surfaces[`discord:${one.appId}`];
    waiting.delete(botId);
    tried.delete(botId);
    await one.stop().catch(() => {});
    // A saved session belongs to one installation (app and generation): a new token, or an unlink, leaves none to resume.
    if (forget) await db.query('DELETE FROM live_sessions WHERE id IN ($1, $2)', [sessionId(one.appId, one.version), sessionId(one.appId, one.version, true)]).catch(() => {});
  }
  const isOwner = async (row, externalUserId) => (await db.query("SELECT 1 FROM identities WHERE user_id = $1 AND surface = 'discord' AND workspace_id = '' AND external_user_id = $2", [row.user_id, externalUserId])).rows.length > 0;
  /** Read each time: switched off means from the next message on. Which time it is on for (guests_rev), or null when it is off. */
  const guestsRev = async (row) => (await db.query("SELECT guests_rev FROM bot_discord_apps WHERE bot_id = $1 AND version = $2 AND status = 'ok' AND guests", [row.bot_id, row.version])).rows[0]?.guests_rev ?? null;
  /**
   * Somebody else, in a server, where the owner lets others talk to this bot. Never reaches the router, so never a command, a run or anything
   * else of the owner's: the database takes the message in (packages/db/src/guests.js) or doesn't, and nobody is told which. m.guest.rev is from
   * when they were let in, so a message that was still on its way when the switch went off isn't taken in after it is on again.
   */
  async function hearGuest(row, m) {
    if (!m.guest || m.private || !m.text) return;
    // react says where it was heard: that is how a thread is told from a message, so an answer never leaves a thread that is gone.
    const to = { surface: m.surface, workspaceId: m.workspaceId, channelId: m.channelId, threadId: m.threadId, via: m.via, react: m.react, ...(m.follows ? { follows: true } : {}), ...(m.answered ? { answered: m.answered } : {}) };
    await db.query('SELECT discord_guest_admit($1, $2, $3, $4, $5, $6, $7)', [row.bot_id, row.version, m.guest.rev, m.dedupeKey, m.externalUserId, JSON.stringify(to), m.text.slice(0, GUEST_LIMITS.text)]);
  }
  /** People are talking, and the owner lets this bot join in: the database says whether it may take a look there (packages/db/src/joins.js), and the worker does. */
  async function overhear(row, m) {
    const to = { surface: m.surface, workspaceId: m.workspaceId, channelId: m.channelId, threadId: m.threadId, via: m.via, react: m.react };
    await db.query('SELECT discord_join_look($1, $2, $3, $4, $5)', [row.bot_id, row.version, m.joins.rev, m.react.channelId, JSON.stringify(to)]);
  }
  /**
   * The owner is heard: in a direct message, or in a server where they mention the bot. Others only in a server, and only when the owner switched
   * that on. Anybody else is dropped with no answer at all, and so is anything for an installation that is over.
   */
  const gate = (row, entry) => async ({ whole, ...m }) => { // whole is for the rules alone
    if (running.get(row.bot_id) !== entry || m.gen !== row.version || m.botId !== row.bot_id) return null;
    // Also whether its owner made it silent in that channel: then nobody is heard there, the owner neither.
    try { await appFence(db, { botId: row.bot_id, gen: row.version, at: m })(); } catch { return null; }
    if (m.kind === 'overheard') {
      if (m.joins) await overhear(row, m).catch((err) => log('could not ask for a look at a conversation', { bot: row.bot_id, ...dbError(err) }));
      if (m.said) { // for the rules alone: nobody is let in, and nothing of it goes anywhere else
        const { said: { externalUserId, text }, ...where } = m;
        await (async () => rules.run(row, { ...where, text, ...(!await isOwner(row, externalUserId) && { guest: { rev: null } }) }))().catch((err) => log('rules not looked at', { bot: row.bot_id, ...dbError(err) }));
      }
      return null;
    }
    const owner = await isOwner(row, m.externalUserId);
    // The bot's rules, for the owner's words in a server and for others'. They never keep anybody from being heard. Not for somebody who stopped being the owner in between, or became it.
    if (owner === !m.guest) await rules.run(row, { ...m, whole }).catch(() => {}); // logged there; Discord doesn't send it again
    if (owner) return hear(m);
    if (m.guest?.rev !== null) await hearGuest(row, m).catch((err) => log('could not take in a message from somebody else', { bot: row.bot_id, ...dbError(err) }));
    return null;
  };
  /** A button on a message of this app was pressed, by anybody who can see it. Only those whose answer is for who pressed alone: the others are all on messages of the shared archie. */
  const press = (row, entry) => async (m) => {
    if (running.get(row.bot_id) !== entry || m.gen !== row.version || m.botId !== row.bot_id) return null;
    return route.aside?.(m) ?? null;
  };
  const joinsOf = (row) => (row.joins ? { rev: row.joins_rev } : null);
  /** Is it to be sent the words of every message? Only with a rule that needs them, and once its owner switched that on at Discord: asking without it ends the connection. */
  async function hasWords(row, surface) {
    if (!row.follows || (noWords.get(row.bot_id) ?? 0) > now()) return false;
    const may = await surface.mayRead().catch((err) => { log('could not ask Discord for Message Content', { bot: row.bot_id, ...dbError(err) }); return false; });
    if (may) noWords.delete(row.bot_id); else noWords.set(row.bot_id, now() + ASK_MS);
    return may;
  }
  async function open(row) {
    if (running.size >= MAX_APPS) { log('too many discord apps', {}); return; }
    // A copy that is not there, too old or without this app yet is not "no token": the app is tried again later, never marked broken.
    const token = await vault?.get(tokenName({ userId: row.user_id, botId: row.bot_id, appId: row.app_id, gen: row.version })).catch((error) => { if (error?.name === 'ProjectionUnavailable') throw error; return null; });
    if (!token) return broken(row);
    const fence = appFence(db, { botId: row.bot_id, gen: row.version });
    const entry = { version: row.version, appId: row.app_id, fence, joins: joinsOf(row), follows: row.follows, words: false, asked: new Map(), stop: async () => {} };
    running.set(row.bot_id, entry);
    const mine = () => running.get(row.bot_id) === entry; // a close handler of an older connection must not touch the new one
    const surface = make({
      appId: row.app_id, botToken: token, log, fetch,
      own: { botId: row.bot_id, userId: row.user_id, gen: row.version, botUserId: row.bot_user_id, fence, hears: async (externalUserId) => {
        if (await isOwner(row, externalUserId)) return 'owner';
        const rev = await guestsRev(row);
        return (rev !== null || await rules.any(row.bot_id)) && { rev }; // no rev: only for the bot's rules, and it isn't let in
      }, follows: () => entry.follows, joins: (place) => { // asked for every message in every channel, so without a query: the switch as of the last look, and the database has the last word
        if (!entry.joins || (entry.asked.get(place) ?? 0) > now()) return null;
        if (entry.asked.size >= 1000) entry.asked.clear();
        entry.asked.set(place, now() + REST_MS);
        return entry.joins;
      } },
      live: { onHopeless: (code) => {
        if (!mine()) return;
        // Its switch went off in the meantime. That is no reason to stop hearing its owner: on again without the words.
        if (code === NOT_ALLOWED && entry.words) { noWords.set(row.bot_id, now() + RETRY_MS); close(row.bot_id, { forget: true }).then(() => tick()); return; }
        broken(row).catch((err) => log('could not mark it broken', dbError(err))); } },
    });
    surfaces[`discord:${row.app_id}`] = surface;
    entry.surface = surface;
    entry.words = await hasWords(row, surface);
    entry.stop = await surface.listen(gate(row, entry), liveSession(db, sessionId(row.app_id, row.version, entry.words)), { words: entry.words, onPress: press(row, entry) });
    log('discord app connected', { bot: row.bot_id });
  }

  /** The app's own name and picture follow the bot's: only what changed, and not again soon after Discord said no. */
  async function sync(row) {
    const one = running.get(row.bot_id);
    if (!row.sync_profile || !one || one.version !== row.version || (waiting.get(row.bot_id) ?? 0) > now()) return;
    const name = String(row.display_name ?? row.name).slice(0, 32);
    const nameDue = name.length >= 2 && name !== row.synced_name && tried.get(row.bot_id)?.name !== name;
    const pictureDue = row.avatar_id && row.avatar_id !== row.synced_avatar && tried.get(row.bot_id)?.avatar !== row.avatar_id;
    if (!nameDue && !pictureDue) return;
    let note = null;
    const set = async (change, done, value) => {
      try { await change(); await db.query(done, [row.bot_id, row.version, value]); } catch (err) {
        waiting.set(row.bot_id, now() + RETRY_MS);
        log('could not set the app profile', { bot: row.bot_id, ...dbError(err) });
        return err;
      }
      return null;
    };
    if (pictureDue) {
      tried.set(row.bot_id, { ...tried.get(row.bot_id), avatar: row.avatar_id });
      // A drawing archie gave the bot by itself is only for an app without a picture: one its owner set in Discord stays.
      const change = async () => { if (!isDefaultPicture(row.avatar_id) || !await one.surface.hasPicture()) await one.surface.profile({ png: row.avatar_png }); };
      if (await set(change, 'SELECT discord_app_synced_avatar($1, $2, $3)', row.avatar_id)) note = 'failed';
    }
    if (nameDue) {
      tried.set(row.bot_id, { ...tried.get(row.bot_id), name });
      const err = await set(() => one.surface.profile({ name }), 'SELECT discord_app_synced_name($1, $2, $3)', name);
      if (err) { note = err.slow ? 'name_rate_limited' : 'failed'; if (err.slow) tried.delete(row.bot_id); }
    }
    await db.query('SELECT discord_app_sync_note($1, $2, $3)', [row.bot_id, row.version, note]);
  }

  async function look() {
    const { rows } = await db.query(`SELECT a.bot_id, a.user_id, a.app_id, a.bot_user_id, a.version, a.status, a.sync_profile, a.synced_name, a.synced_avatar, a.joins, a.joins_rev,
        EXISTS (SELECT 1 FROM triggers t JOIN users u ON u.id = b.user_id AND u.paused_at IS NULL AND u.deleting_at IS NULL WHERE b.ready_at IS NOT NULL AND t.bot_id = a.bot_id AND t.kind = 'rule' AND t.enabled AND t.spec->>'on' IN ('channel', 'channel-about', 'channel-pass') AND t.spec->>'app' = 'discord') AS follows, b.name, b.display_name, b.avatar_id, b.avatar_png
      FROM bot_discord_apps a JOIN bots b ON b.id = a.bot_id WHERE b.deleted_at IS NULL`);
    const live = new Map(rows.filter((r) => r.status === 'ok').map((r) => [r.bot_id, r]));
    for (const [botId, one] of [...running]) {
      const row = live.get(botId);
      if (!row || row.version !== one.version) await close(botId, { forget: true });
      else {
        Object.assign(one, { joins: joinsOf(row), follows: row.follows });
        if (one.words && !row.follows) await close(botId, { forget: true }); // no rule needs the words any more: opened again below without them
        else if (!one.words && one.surface && await hasWords(row, one.surface)) await close(botId); // opened again below, with the words
      }
    }
    for (const row of live.values()) {
      if (closed) return;
      if (!running.has(row.bot_id) && (failed.get(row.bot_id)?.at ?? 0) <= now()) {
        await open(row).then(() => failed.delete(row.bot_id), async (err) => {
          // Waiting for the copy of the token (web not up yet, a copy out of date) is tried again soon and never counts towards the long waits.
          const waiting = err?.name === 'ProjectionUnavailable';
          const n = waiting ? 0 : (failed.get(row.bot_id)?.n ?? 0) + 1;
          failed.set(row.bot_id, { n, at: now() + (waiting ? WAIT_MS : BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)]) });
          log('could not start a discord app', { bot: row.bot_id, ...dbError(err) });
          await close(row.bot_id);
        });
      }
      await sync(row).catch((err) => log('profile sync failed', { bot: row.bot_id, ...dbError(err) }));
    }
  }
  const tick = () => (ticking ??= look().catch((err) => log('looking for discord apps failed', dbError(err))).finally(() => { ticking = null; }));
  const loop = () => { timer = setTimeout(async () => { await tick(); if (!closed) loop(); }, pollMs); timer.unref?.(); };
  loop();
  return {
    tick,
    async stop() {
      closed = true;
      clearTimeout(timer);
      await ticking;
      await Promise.allSettled([...running.keys()].map((id) => close(id)));
    },
  };
}
