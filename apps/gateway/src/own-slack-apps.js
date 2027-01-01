// Bots with their own Slack app: one live connection each (Socket Mode), started and stopped as tokens are added, changed or removed,
// without restarting the gateway. Like own-apps.js for Discord, with less to do: Slack lets nobody set an app's
// name or picture, and a connection has nothing to resume. Each app's surface is put in `surfaces` under slack:<app id>.
import { botIdentity } from '@archie/core';
import { dbError, GUEST_LIMITS } from '@archie/db';
import { createSlack, ownTokenName, unpackTokens } from '@archie/slack';
import { appChannels, appFence } from '@archie/web';
import { createRules } from './rules.js';
import { listener } from './server.js';

const WAIT_MS = 5_000; // before an app whose token copy is not there yet is tried again
const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000]; // before an app that would not start is tried again
const REST_MS = 10_000; // after asking for a look at a conversation, more messages there don't ask again
const MAX_APPS = 200; // at most this many connections from one gateway

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ get: (name: string) => Promise<string|null> }|null} o.vault   the vault for own apps, read only
 * @param {Record<string, object>} o.surfaces   shared with the router: apps are added and removed here
 * @param {(incoming: object) => Promise<object>} o.route
 * @param {(event: string, fields?: object) => void} o.log
 * @param {string} [o.origin]   where bots' pictures are served
 * @param {typeof createSlack} [o.make]
 * @returns {{ tick: () => Promise<void>, stop: () => Promise<void> }}   tick: look now; stop: close everything and stop looking
 */
export function manageOwnSlackApps({ db, vault, surfaces, route, log, origin, pollMs = 15_000, make = createSlack, now = Date.now, fetch, live = {} }) {
  const running = new Map(); // bot id -> { version, appId, fence, surface, stop }
  const failed = new Map(); // bot id -> { n, at }: apps that would not start, so they are not tried at every look
  const hear = listener(route, log);
  const rules = createRules({ db, log });
  let timer = null;
  let ticking = null;
  let closed = false;

  /** Who the owner is in the workspace the app is in. */
  const ownerThere = async (row) => (await db.query("SELECT external_user_id FROM identities WHERE user_id = $1 AND surface = 'slack' AND workspace_id = $2 ORDER BY created_at", [row.user_id, row.team_id])).rows.map((r) => r.external_user_id);
  const isOwner = async (row, externalUserId) => (await ownerThere(row)).includes(externalUserId);

  /** Read each time: switched off means from the next message on. Which time it is on for, or null when it is off (as in own-apps.js). */
  const guestsRev = async (row) => (await db.query("SELECT guests_rev FROM bot_slack_apps WHERE bot_id = $1 AND version = $2 AND status = 'ok' AND channels AND guests", [row.bot_id, row.version])).rows[0]?.guests_rev ?? null;
  /**
   * Somebody else, where they mentioned the bot in a channel and its owner lets others talk to it. As in own-apps.js: it never reaches the router,
   * the database takes it in (packages/db/src/guests.js) or doesn't, and nobody is told which.
   */
  async function hearGuest(row, m) {
    if (!m.guest || m.private || !m.text) return;
    const to = { surface: m.surface, workspaceId: m.workspaceId, channelId: m.channelId, threadId: m.threadId, via: m.via, react: m.react };
    await db.query('SELECT slack_guest_admit($1, $2, $3, $4, $5, $6, $7)', [row.bot_id, row.version, m.guest.rev, m.dedupeKey, m.externalUserId, JSON.stringify(to), m.text.slice(0, GUEST_LIMITS.text)]);
  }

  /** People are talking, and the owner lets this bot join in. As in own-apps.js: the database says whether it may take a look there, and the worker does. */
  async function overhear(row, m) {
    const to = { surface: m.surface, workspaceId: m.workspaceId, channelId: m.channelId, threadId: m.threadId, via: m.via, react: m.react };
    await db.query('SELECT slack_join_look($1, $2, $3, $4, $5)', [row.bot_id, row.version, m.joins.rev, m.place, JSON.stringify(to)]);
  }

  /** A token stopped working. The bot's card on the page says so; nobody is written to. */
  async function broken(row) {
    await db.query('SELECT slack_app_mark_broken($1, $2) AS user_id', [row.bot_id, row.version]);
    log('slack app tokens no longer work', { bot: row.bot_id });
    if (running.get(row.bot_id)?.version === row.version) await close(row.bot_id);
  }
  async function close(botId) {
    const one = running.get(botId);
    if (!one) return;
    running.delete(botId);
    if (surfaces[`slack:${one.appId}`] === one.surface) delete surfaces[`slack:${one.appId}`];
    await one.stop().catch(() => {});
  }
  /** The owner is heard, and others where the owner allows it. Anybody else is dropped with no answer at all, and so is anything for an installation that is over. */
  const gate = (row, entry) => async ({ whole, shared, ...m }) => { // those two are for the rules alone
    if (running.get(row.bot_id) !== entry || m.gen !== row.version || m.botId !== row.bot_id) return null;
    const fence = appFence(db, { surface: 'slack', botId: row.bot_id, gen: row.version, at: m }); // as in own-apps.js: also whether it is silent in that channel
    if (m.kind === 'overheard') {
      // A look is not worth hearing from Slack again.
      if (m.joins) await fence().then(() => overhear(row, m)).catch((err) => { if (!err.fenced) log('could not ask for a look at a conversation', { bot: row.bot_id, ...dbError(err) }); });
      // A rule is: what couldn't be looked at is when Slack sends it again. It sets off rules and nothing else, and nobody is let in or answered.
      if (m.said) {
        try { await fence(); } catch (err) { if (err.fenced) return null; throw err; }
        const { said: { externalUserId, text }, ...where } = m;
        await rules.run(row, { ...where, text, ...(!await isOwner(row, externalUserId) && { guest: { rev: null } }) });
      }
      return null;
    }
    try { await fence(); } catch (err) { if (err.fenced) return null; throw err; } // not known: Slack sends it again
    // Let in as somebody else, it is never heard as the owner, and the other way round: who they are may have changed in between.
    const owner = await isOwner(row, m.externalUserId);
    if (owner !== !m.guest) return null;
    // The bot's rules, for the owner's words in a channel and for others'. They never keep anybody from being heard, and what couldn't be looked at is
    // when Slack sends it again: neither a rule nor the message is taken twice.
    const unruled = await rules.run(row, { ...m, whole, shared }).then(() => null, (err) => err);
    let heard = null;
    if (owner) heard = await hear(m);
    else if (m.guest.rev !== null) await hearGuest(row, m); // not taken in because the database is away: Slack sends it again
    if (unruled) throw unruled;
    return heard;
  };
  /** A button on a message of this app was pressed: as in own-apps.js, only those whose answer is for who pressed alone. */
  const press = (row, entry) => async (m) => {
    if (running.get(row.bot_id) !== entry || m.gen !== row.version || m.botId !== row.bot_id) return null;
    return route.aside?.(m) ?? null;
  };
  const joinsOf = (row) => (row.joins ? { rev: row.joins_rev } : null);
  async function open(row) {
    if (running.size >= MAX_APPS) { log('too many slack apps', {}); return; }
    // A copy that is not there, too old or without this app yet is not "no token": the app is tried again later, never marked broken.
    const secret = await vault?.get(ownTokenName({ userId: row.user_id, botId: row.bot_id, appId: row.app_id, gen: row.version })).catch((error) => { if (error?.name === 'ProjectionUnavailable') throw error; return null; });
    const tokens = secret && unpackTokens(secret);
    if (!tokens) return broken(row);
    const fence = appFence(db, { surface: 'slack', botId: row.bot_id, gen: row.version });
    const entry = { version: row.version, appId: row.app_id, fence, joins: joinsOf(row), follows: row.follows, asked: new Map(), stop: async () => {} };
    running.set(row.bot_id, entry);
    const surface = make({
      appId: row.app_id, teamId: row.team_id, ...tokens, log, fetch,
      own: { botId: row.bot_id, userId: row.user_id, gen: row.version, botUserId: row.bot_user_id, fence,
        // For what the gateway says through it itself (sign in again, not ready yet). Asked each time: the picture may change.
        face: async () => { const [bot] = (await db.query('SELECT name, avatar_id AS "avatarId" FROM bots WHERE id = $1 AND deleted_at IS NULL', [row.bot_id])).rows; return bot && botIdentity(bot, origin); },
        hears: async (externalUserId) => {
        if (await isOwner(row, externalUserId)) return 'owner';
        const rev = await guestsRev(row);
        return (rev !== null || await rules.any(row.bot_id)) && { rev }; // no rev: only for the bot's rules, and it isn't let in
      }, channels: appChannels(db, { botId: row.bot_id, gen: row.version }), follows: () => entry.follows, joins: (place) => { // as in own-apps.js: without a query, and the database has the last word
        if (!entry.joins || (entry.asked.get(place) ?? 0) > now()) return null;
        if (entry.asked.size >= 1000) entry.asked.clear();
        entry.asked.set(place, now() + REST_MS);
        return entry.joins;
      } },
      // A close of an older connection must not touch the new one. Fenced: it was changed or removed here, not by Slack; the next look closes it.
      live: { ...live, onHopeless: (why) => { if (why !== 'fenced' && running.get(row.bot_id) === entry) broken(row).catch((err) => log('could not mark it broken', dbError(err))); } },
    });
    surfaces[`slack:${row.app_id}`] = surface;
    entry.surface = surface;
    entry.stop = await surface.listen(gate(row, entry), { onPress: press(row, entry) });
    log('slack app connected', { bot: row.bot_id });
  }

  async function look() {
    const { rows } = await db.query(`SELECT a.bot_id, a.user_id, a.app_id, a.team_id, a.bot_user_id, a.version, a.channels AND a.joins AS joins, a.joins_rev, b.name,
        a.channels AND EXISTS (SELECT 1 FROM triggers t WHERE t.bot_id = a.bot_id AND t.kind = 'rule' AND t.enabled AND t.spec->>'on' IN ('channel', 'channel-about', 'channel-pass')) AS follows
      FROM bot_slack_apps a JOIN bots b ON b.id = a.bot_id WHERE a.status = 'ok' AND b.deleted_at IS NULL`);
    const current = new Map(rows.map((r) => [r.bot_id, r]));
    for (const [botId, one] of [...running]) {
      const row = current.get(botId);
      if (row?.version !== one.version) await close(botId);
      else Object.assign(one, { joins: joinsOf(row), follows: row.follows });
    }
    for (const row of current.values()) {
      if (closed) return;
      if (running.has(row.bot_id) || (failed.get(row.bot_id)?.at ?? 0) > now()) continue;
      await open(row).then(() => failed.delete(row.bot_id), async (err) => {
        // Waiting for the copy of the tokens (web not up yet, a copy out of date) is tried again soon and never counts towards the long waits.
        const waiting = err?.name === 'ProjectionUnavailable';
        const n = waiting ? 0 : (failed.get(row.bot_id)?.n ?? 0) + 1;
        failed.set(row.bot_id, { n, at: now() + (waiting ? WAIT_MS : BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)]) });
        log('could not start a slack app', { bot: row.bot_id, ...dbError(err) });
        await close(row.bot_id);
      });
    }
  }
  const tick = () => (ticking ??= look().catch((err) => log('looking for slack apps failed', dbError(err))).finally(() => { ticking = null; }));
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
