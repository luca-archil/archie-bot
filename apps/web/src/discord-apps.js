import { dbError, LEVELS } from '@archie/db';
// A bot's own Discord app: its owner makes the app in Discord's developer portal and pastes its bot token here. The token
// is sealed in its own vault (ARCHIE_DISCORD_KEY, not the connector vault) under a name made from owner, bot, app and
// generation. Only this process writes there. Nothing here returns the token, and nothing logs it.
//
// The generation is bot_discord_apps.version. A new token, and an unlink, each take a new one; whatever was made for an older
// one (a live connection, a reply, a profile change) finds out with fence() and stops.
import { Refused } from './onboarding.js';

/** Which table holds the own apps of a chat service. */
const TABLES = { discord: 'bot_discord_apps', slack: 'bot_slack_apps' };

/** Whether the owner of a bot with its own Slack app has channels switched on, for this installation. Asked each time, so off is off at once. */
export function appChannels(db, { botId, gen }) {
  return async () => (await db.query("SELECT 1 FROM bot_slack_apps WHERE bot_id = $1 AND version = $2 AND status = 'ok' AND channels", [botId, gen])).rows.length === 1;
}

/**
 * Asks, at the moment something is sent for an app (every request and retry, the live connection, every message
 * taken in), whether its generation is still the current one. Nothing is remembered but a "no": that is for good.
 * at: a place to answer. Then also whether its owner made the bot silent in that channel, which can end again.
 * @returns {() => Promise<void>}   throws a refusal when it is over
 */
export function appFence(db, { botId, gen, surface = 'discord', at = null }) {
  const table = TABLES[surface];
  if (!table) throw new TypeError(`no own apps on ${surface}`);
  let over = false;
  const refuse = (why = 'this app was changed or removed') => Object.assign(new Error(why), { refused: true, fenced: true });
  const place = at && JSON.stringify({ surface, botId, channelId: at.channelId, threadId: at.threadId, private: at.private }); // the last two: is it a direct message?
  return async () => {
    if (over) throw refuse();
    // The owner and the bot are read live too: an account that is going, or a bot that is gone, sends nothing, before any job runs.
    const { rows } = await db.query(`SELECT quiet_there($3::jsonb) AS quiet FROM ${table} a JOIN users u ON u.id = a.user_id JOIN bots b ON b.id = a.bot_id
      WHERE a.bot_id = $1 AND a.version = $2 AND a.status = 'ok' AND u.deleting_at IS NULL AND b.deleted_at IS NULL`, [botId, gen, place]);
    if (!rows.length) { over = true; throw refuse(); }
    if (rows[0].quiet) throw refuse('this bot is silent in that channel');
  };
}

/**
 * Saves what an own app signs in with, for either service: on record, then in the vault, then in use, or not at all.
 * @param {{ db: object, vault: object, sweep: (userId: string) => Promise<void>, log: Function }} o
 */
export function createAppSaver({ db, vault, sweep, log }) {
  /**
   * reserve: takes a generation and puts the vault name on record; no slot when the owner is going, the bot is not theirs, or it was unlinked.
   * attach: the one routine call that switches the app on (n: 1), given the generation.
   */
  return async function save(userId, secret, { claim, reserve, attach }) {
    // The database takes a generation of its own for this attempt (never used before, never again), builds the vault name from the owner,
    // bot, app and that generation, and puts it on record as pending before it is in the vault, so an account deletion or a crash finds
    // it. No row points at it yet. Nothing comes back when the owner is going, the bot is not theirs, or it was unlinked meanwhile.
    const { rows: [slot] } = await reserve();
    if (!slot) throw new Refused('changed');
    const { gen, ref } = slot;
    const lose = async (code) => {
      await db.query('SELECT discord_secret_abandon($1, $2)', [userId, ref]);
      await sweep(userId).catch((err) => log('own app token sweep failed', dbError(err)));
      throw new Refused(code);
    };
    let done;
    let lost; // what the claim said, as against a write whose answer never came: that one stays on record as it is
    const mine = async (tx) => { try { await claim?.(tx); } catch (err) { lost = err; throw err; } };
    let written;
    try {
      // Asked under the vault's lock, and once more in the transaction that switches the app on: whoever is taken off the list or signs
      // out before that is done gets no app, and what was saved for it is undone below.
      written = await vault.set(ref, secret, { allowed: async () => { await mine(); return (await db.query('SELECT 1 FROM discord_secrets WHERE ref = $1 AND NOT closed', [ref])).rows.length === 1; } });
      // One routine call: the secret's row is locked (so a sweep waits, and finds it active), the generation on record is still
      // the one the database kept with the reservation, the bot was not unlinked since the save began, and the owner and bot still exist; only then is the app row written, this token made
      // active and the one it replaces retired. Anything else changed, and this save is undone.
      if (written) {
        ({ rows: [done] } = await db.transaction(async (tx) => {
          await mine(tx);
          return attach(tx, gen);
        }));
      }
    } catch (err) {
      if (err.code === '23505') return lose('app_taken');
      if (written || err === lost) await lose('changed').catch(() => {});
      throw err;
    }
    if (!done?.n) return lose('changed');
    await sweep(userId).catch((err) => log('own app token sweep failed', dbError(err))); // the one this replaced
  };
}

/** Could this name an installation: a bot's id and a generation? */
export const isInstallation = (id, version) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) && Number.isInteger(version) && version >= 0 && version <= 2 ** 31 - 1;

/** What the owner can let a bot do with other people. Each is off until switched on, and has its own routine that checks whose bot it is. */
const PERMISSIONS = {
  guests: 'SELECT discord_app_guests($1, $2, $3, $4) AS n', // others in a server may talk to it: replies only (packages/provision/src/guest.js)
  joins: 'SELECT discord_app_joins($1, $2, $3, $4) AS n', // it may join in on a conversation there that nobody asked it into (packages/db/src/joins.js)
};

/**
 * How much the bot does of a permission: one of LEVELS (packages/db/src/levels.js), whether that permission is on or not. For the installation
 * the owner's page showed, as permit().
 * @param {string} routine   discord_app_level or slack_app_level
 */
export async function chooseLevel(db, routine, userId, { id, version }, permission, level) {
  if (!Object.hasOwn(LEVELS, permission)) throw new Refused('no_such_permission');
  if (typeof level !== 'string' || !Object.hasOwn(LEVELS[permission], level)) throw new Refused('no_such_level');
  if (!isInstallation(id, version)) throw new Refused('changed');
  const { rows: [{ n }] } = await db.query(`SELECT ${routine}($1, $2, $3, $4, $5) AS n`, [userId, id, version, permission, level]);
  if (!n) throw new Refused('changed');
}

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ set: Function, delete: Function, get: Function }|null} o.vault   the Discord vault; null: not available here
 * @param {(token: string) => Promise<{ appId: string, botUserId: string, name: string, isPublic: boolean }>} o.inspect   asks Discord what the token is for; throws if it
 * @param {{ appIds?: string[], botUserIds?: string[] }} [o.reserved]   the shared archie app: nobody's own app may be it
 * @param {(event: string, fields?: Record<string, string>) => void} [o.log]
 */
export function createDiscordApps({ db, vault, attach = true, inspect, reserved = {}, pendingMs = 5 * 60_000, log = () => {} }) {
  /**
   * Delete every token that no live row points at any more. Closed first, so none is written after it was deleted. One that
   * is still being saved (pending, and young) is left alone: its row does not point at it yet. A token a save has published
   * (active) is closed only once something retired it (a new token, an unlink): whether a row points at it is read in the
   * same statement as the close, which cannot tell a publish that happens at that moment. A save and a sweep meet at the
   * secret's row lock (see set()).
   */
  async function sweep(userId) {
    const { rows } = await db.query('SELECT ref, user_id FROM discord_secrets_close($1, $2)', [userId ?? null, pendingMs]);
    if (rows.length && !vault) throw new Refused('discord_off');
    for (const { ref } of rows) await vault.delete(ref);
    await db.query('SELECT discord_secrets_finish($1, $2::text[])', [userId ?? null, rows.map((r) => r.ref)]);
  }
  const save = createAppSaver({ db, vault, sweep, log });
  const botRow = async (userId, name) => {
    const { rows: [bot] } = await db.query('SELECT b.id, coalesce((SELECT c.n FROM discord_unlinks c WHERE c.bot_id = b.id), 0) AS unlinks FROM bots b WHERE b.user_id = $1 AND b.name = $2 AND b.deleted_at IS NULL', [userId, String(name)]);
    if (!bot) throw new Refused('no_such_bot');
    return bot;
  };
  const botOf = async (userId, name) => (await botRow(userId, name)).id;
  /** Unlinked first (every older generation stops, and none comes back: the next one is a new number), then the token is deleted, then the row. */
  async function drop(userId, botId) {
    await db.query('SELECT discord_bot_unlink($1, $2)', [userId, botId]);
    await sweep(userId);
  }

  return {
    sweep,
    /** Give a bot its own app, or a new token for it. @returns {Promise<{ appName: string, isPublic: boolean }>} */
    async set(userId, botName, token, { claim } = {}) {
      // Only where the programs are proven to run as separate users (see deploy/isolate.js); removing is always allowed.
      if (!vault || !attach) throw new Refused('discord_off');
      // Read before anything else: an unlink from here on ends this save, however far it has got.
      const { id: botId, unlinks } = await botRow(userId, botName);
      const secret = String(token ?? '').trim();
      let app;
      try { app = await inspect(secret); } catch (err) {
        log('discord token refused', { error: err.refused || err.code ? String(err.code ?? 'refused') : 'unreachable' });
        throw new Refused(err.refused ? 'bad_token' : 'discord_unreachable');
      }
      if (reserved.appIds?.includes(app.appId) || reserved.botUserIds?.includes(app.botUserId)) throw new Refused('reserved_app');
      await claim?.(); // Discord was waited for
      await save(userId, secret, {
        claim,
        reserve: () => db.query('SELECT gen, ref FROM discord_secret_reserve($1, $2, $3, $4)', [userId, botId, app.appId, unlinks]),
        attach: async (tx, gen) => {
          const { rows: [had] } = await tx.query("SELECT 1 FROM bot_discord_apps WHERE bot_id = $1 AND user_id = $2 AND app_id = $3 AND status <> 'disabled'", [botId, userId, app.appId]);
          const done = await tx.query('SELECT discord_app_attach($1, $2, $3, $4, $5, $6, $7) AS n', [botId, userId, app.appId, app.botUserId, app.name, app.isPublic, gen]);
          // A newly connected app gets the bot's name and picture until its owner stops that. A new token for the same app keeps what they chose.
          if (done.rows[0].n && !had) await tx.query('SELECT discord_app_sync_profile($1, $2, true)', [userId, botId]);
          return done;
        },
      });
      return { appName: app.name, isPublic: app.isPublic };
    },
    /** Back to the shared archie. Its connection closes at once, and its token is deleted. */
    async remove(userId, botName) { await drop(userId, await botOf(userId, botName)); },
    /** For a bot that is gone as well. Only unlinks (the worker has no right to write the vault): sweep() finishes it. */
    async disable(userId, botId) { await db.query('SELECT discord_bot_unlink($1, $2)', [userId, botId]); },
    drop(userId, botId) { return drop(userId, botId); },
    /** The owner agrees, or doesn't, that archie sets the app's name and picture. */
    async syncProfile(userId, botName, on) {
      const botId = await botOf(userId, botName);
      const { rows: [{ n }] } = await db.query('SELECT discord_app_sync_profile($1, $2, $3) AS n', [userId, botId, !!on]);
      if (!n) throw new Refused('no_such_bot');
    },
    /**
     * The owner switches one of the bot's permissions on or off, for the installation their page showed: botId and version, not the bot's name,
     * so a page from before the app was replaced says nothing about the new one.
     */
    async permit(userId, { id, version }, permission, on) {
      if (!Object.hasOwn(PERMISSIONS, permission)) throw new Refused('no_such_permission');
      if (!isInstallation(id, version)) throw new Refused('changed');
      const { rows: [{ n }] } = await db.query(PERMISSIONS[permission], [userId, id, version, on === true]);
      if (!n) throw new Refused('changed');
    },
    level: (userId, card, permission, level) => chooseLevel(db, 'discord_app_level', userId, card, permission, level),
  };
}
