// A bot's own Discord app: its owner makes the app in Discord's developer portal and pastes its bot token here. The token
// is sealed in its own vault (ARCHIE_DISCORD_KEY, not the connector vault) under a name made from owner, bot, app and
// generation. Only this process writes there. Nothing here returns the token, and nothing logs it.
//
// The generation is bot_discord_apps.version. A new token, and an unlink, each take a new one; whatever was made for an older
// one (a live connection, a reply, a profile change) finds out with fence() and stops.
import { tokenName } from '@archie/discord';
import { Refused } from './onboarding.js';

const FENCE_MS = 3_000; // how long "still the same generation" is believed

/**
 * Asks, before something is sent to Discord for an app, whether its generation is still the current one.
 * The first no is for good: a generation does not come back.
 * @returns {() => Promise<void>}   throws a refusal when it is over
 */
export function appFence(db, { botId, gen }, { ms = FENCE_MS, now = Date.now } = {}) {
  let until = 0;
  let over = false;
  return async () => {
    if (over) throw Object.assign(new Error('this Discord app was changed or removed'), { refused: true, fenced: true });
    if (now() < until) return;
    const { rows } = await db.query("SELECT 1 FROM bot_discord_apps WHERE bot_id = $1 AND version = $2 AND status = 'ok'", [botId, gen]);
    if (!rows.length) { over = true; throw Object.assign(new Error('this Discord app was changed or removed'), { refused: true, fenced: true }); }
    until = now() + ms;
  };
}

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ set: Function, delete: Function, get: Function }|null} o.vault   the Discord vault; null: not available here
 * @param {(token: string) => Promise<{ appId: string, botUserId: string, name: string, isPublic: boolean }>} o.inspect   asks Discord what the token is for; throws if it
 * @param {{ appIds?: string[], botUserIds?: string[] }} [o.reserved]   the shared archie app: nobody's own app may be it
 * @param {(event: string, fields?: Record<string, string>) => void} [o.log]
 */
export function createDiscordApps({ db, vault, inspect, reserved = {}, log = () => {} }) {
  /** Delete every token that no live row points at any more. Closed first, so none is written after it was deleted. */
  async function sweep(userId) {
    const { rows } = await db.query(`UPDATE discord_secrets s SET closed = true WHERE ${userId ? 's.user_id = $1 AND' : 'true AND'}
      NOT EXISTS (SELECT 1 FROM bot_discord_apps b WHERE b.status <> 'disabled' AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version)
      RETURNING ref, user_id`, userId ? [userId] : []);
    if (rows.length && !vault) throw new Refused('discord_off');
    for (const { ref } of rows) await vault.delete(ref);
    if (rows.length) await db.query('DELETE FROM discord_secrets WHERE ref = ANY($1::text[])', [rows.map((r) => r.ref)]);
    await db.query(`DELETE FROM bot_discord_apps WHERE status = 'disabled'${userId ? ' AND user_id = $1' : ''}`, userId ? [userId] : []);
  }
  const botOf = async (userId, name) => {
    const { rows: [bot] } = await db.query('SELECT id FROM bots WHERE user_id = $1 AND name = $2 AND deleted_at IS NULL', [userId, String(name)]);
    if (!bot) throw new Refused('no_such_bot');
    return bot.id;
  };
  /** Unlinked first (every older generation stops), then the token is deleted, then the row. */
  async function drop(userId, botId, { sweeping = true } = {}) {
    await db.query("UPDATE bot_discord_apps SET status = 'disabled', version = version + 1, updated_at = now() WHERE bot_id = $1 AND user_id = $2", [botId, userId]);
    if (sweeping) await sweep(userId);
  }

  return {
    sweep,
    /** Give a bot its own app, or a new token for it. @returns {Promise<{ appName: string, isPublic: boolean }>} */
    async set(userId, botName, token) {
      if (!vault) throw new Refused('discord_off');
      const botId = await botOf(userId, botName);
      const secret = String(token ?? '').trim();
      let app;
      try { app = await inspect(secret); } catch (err) {
        log('discord token refused', { error: err.refused || err.code ? String(err.code ?? 'refused') : 'unreachable' });
        throw new Refused(err.refused ? 'bad_token' : 'discord_unreachable');
      }
      if (reserved.appIds?.includes(app.appId) || reserved.botUserIds?.includes(app.botUserId)) throw new Refused('reserved_app');
      const { rows: [was] } = await db.query('SELECT version, app_id, sync_profile FROM bot_discord_apps WHERE bot_id = $1 AND user_id = $2', [botId, userId]);
      const gen = (was?.version ?? 0) + 1;
      const ref = tokenName({ userId, botId, appId: app.appId, gen });
      // On record before it is in the vault, so a sweep or an account deletion finds it. Not used until the row points at it.
      const { rows: [saved] } = await db.query(
        'INSERT INTO discord_secrets (ref, user_id) SELECT $2, id FROM users WHERE id = $1 AND deleting_at IS NULL FOR SHARE ON CONFLICT (ref) DO UPDATE SET closed = false RETURNING 1', [userId, ref]);
      if (!saved) throw new Refused('changed');
      const written = await vault.set(ref, secret, { allowed: async () => (await db.query('SELECT 1 FROM discord_secrets WHERE ref = $1 AND NOT closed', [ref])).rows.length === 1 });
      if (!written) { await sweep(userId); throw new Refused('changed'); }
      let done;
      try {
        // Only from the generation that was read: another change in between wins, and this one is undone.
        done = was
          ? await db.query(`UPDATE bot_discord_apps SET app_id = $3, bot_user_id = $4, app_name = $5, is_public = $6, status = 'ok', told = false, sync_note = NULL,
              sync_profile = CASE WHEN app_id = $3 THEN sync_profile ELSE false END,
              synced_name = CASE WHEN app_id = $3 THEN synced_name END, synced_avatar = CASE WHEN app_id = $3 THEN synced_avatar END,
              version = $7, updated_at = now() WHERE bot_id = $1 AND user_id = $2 AND version = $8`, [botId, userId, app.appId, app.botUserId, app.name, app.isPublic, gen, was.version])
          : await db.query(`INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, is_public, version)
              SELECT b.id, b.user_id, $3, $4, $5, $6, $7 FROM bots b WHERE b.id = $1 AND b.user_id = $2 AND b.deleted_at IS NULL ON CONFLICT (bot_id) DO NOTHING`,
          [botId, userId, app.appId, app.botUserId, app.name, app.isPublic, gen]);
      } catch (err) {
        await sweep(userId);
        if (err.code === '23505') throw new Refused('app_taken');
        throw err;
      }
      await sweep(userId);
      if (!done.rowCount) throw new Refused('changed');
      return { appName: app.name, isPublic: app.isPublic };
    },
    /** Back to the shared archie. Its connection closes within a few seconds, and its token is deleted. */
    async remove(userId, botName) { await drop(userId, await botOf(userId, botName)); },
    /** For a bot that is gone as well. Only unlinks (the worker has no right to write the vault): sweep() finishes it. */
    async disable(userId, botId) { await drop(userId, botId, { sweeping: false }); },
    drop(userId, botId) { return drop(userId, botId); },
    /** The owner agrees, or doesn't, that archie sets the app's name and picture. */
    async syncProfile(userId, botName, on) {
      const botId = await botOf(userId, botName);
      const { rowCount } = await db.query("UPDATE bot_discord_apps SET sync_profile = $3, sync_note = NULL, updated_at = now() WHERE bot_id = $1 AND user_id = $2 AND status <> 'disabled'", [botId, userId, !!on]);
      if (!rowCount) throw new Refused('no_such_bot');
    },
    /** The server channels where the bot answers when it is mentioned, besides direct messages. */
    async allowChannel(userId, botName, channelId) {
      const botId = await botOf(userId, botName);
      if (!/^\d{1,20}$/.test(String(channelId ?? '').trim())) throw new Refused('bad_channel');
      const { rows: [n] } = await db.query('SELECT count(*)::int AS n FROM bot_discord_channels WHERE bot_id = $1', [botId]);
      if (n.n >= 20) throw new Refused('too_many_channels');
      const ok = await db.query("INSERT INTO bot_discord_channels (bot_id, channel_id) SELECT $1, $3 FROM bot_discord_apps WHERE bot_id = $1 AND user_id = $2 AND status <> 'disabled' ON CONFLICT DO NOTHING", [botId, userId, String(channelId).trim()]);
      if (!ok.rowCount) { const { rows } = await db.query('SELECT 1 FROM bot_discord_channels WHERE bot_id = $1 AND channel_id = $2', [botId, String(channelId).trim()]); if (!rows.length) throw new Refused('no_such_bot'); }
    },
    async forbidChannel(userId, botName, channelId) {
      const botId = await botOf(userId, botName);
      await db.query('DELETE FROM bot_discord_channels WHERE bot_id = $1 AND channel_id = $2', [botId, String(channelId)]);
    },
  };
}
