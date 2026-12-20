// A bot's own Discord app: its owner makes the app in Discord's developer portal and pastes its bot token here. The token
// is sealed in the vault (and on record in connection_secrets, so deleting the account finds it); the table has only
// what the page shows. Nothing here returns the token, and nothing logs it.
import { randomUUID } from 'node:crypto';
import { Refused } from './onboarding.js';

/**
 * @param {object} o
 * @param {object} o.db
 * @param {ReturnType<import('./vault.js').openVault>|null} o.vault   null: not available here
 * @param {(token: string) => Promise<{ appId: string, botUserId: string, name: string, isPublic: boolean }>} o.inspect   asks Discord what the token is for; throws if it isn't one
 * @param {(event: string, fields?: Record<string, string>) => void} [o.log]
 */
export function createDiscordApps({ db, vault, inspect, log = () => {} }) {
  /** Delete the vault entries no tool and no bot uses any more. Closed first, so none is written after it was deleted. */
  async function sweep(userId) {
    const { rows } = await db.query(`UPDATE connection_secrets s SET closed = true WHERE user_id = $1
      AND NOT EXISTS (SELECT 1 FROM connections c WHERE c.secret_ref = s.ref AND c.status <> 'revoked')
      AND NOT EXISTS (SELECT 1 FROM bot_discord_apps b WHERE b.secret_ref = s.ref) RETURNING ref`, [userId]);
    if (!rows.length) return;
    if (!vault) throw new Refused('discord_off');
    for (const { ref } of rows) await vault.delete(ref);
    await db.query('DELETE FROM connection_secrets WHERE user_id = $1 AND ref = ANY($2::text[])', [userId, rows.map((r) => r.ref)]);
  }
  const botOf = async (userId, name) => {
    const { rows: [bot] } = await db.query('SELECT id FROM bots WHERE user_id = $1 AND name = $2 AND deleted_at IS NULL', [userId, String(name)]);
    if (!bot) throw new Refused('no_such_bot');
    return bot.id;
  };

  return {
    sweep,
    /** Give a bot its own app, or a new token for it. @returns {Promise<{ appName: string, isPublic: boolean }>} */
    async set(userId, botName, token) {
      if (!vault) throw new Refused('discord_off');
      const botId = await botOf(userId, botName);
      let app;
      try { app = await inspect(String(token ?? '').trim()); } catch (err) {
        log('discord token refused', { error: err.refused || err.code ? String(err.code ?? 'refused') : 'unreachable' });
        throw new Refused(err.refused || err.code === 0 || err.slow === false ? 'bad_token' : 'discord_unreachable');
      }
      const ref = `discord/${userId}/${randomUUID()}`;
      // On record before it is in the vault, so deleting the account finds it. Not used until the row points at it.
      const { rows: [saved] } = await db.query(
        'INSERT INTO connection_secrets (ref, user_id) SELECT $2, id FROM users WHERE id = $1 AND deleting_at IS NULL FOR SHARE RETURNING 1', [userId, ref]);
      if (!saved) throw new Refused('changed');
      const written = await vault.set(ref, String(token).trim(), { allowed: async () => (await db.query('SELECT 1 FROM connection_secrets WHERE ref = $1 AND NOT closed', [ref])).rows.length > 0 });
      if (!written) { await sweep(userId); throw new Refused('changed'); }
      try {
        await db.query(`INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, secret_ref, is_public)
          SELECT b.id, b.user_id, $3, $4, $5, $6, $7 FROM bots b WHERE b.id = $1 AND b.user_id = $2 AND b.deleted_at IS NULL
          ON CONFLICT (bot_id) DO UPDATE SET app_id = excluded.app_id, bot_user_id = excluded.bot_user_id, app_name = excluded.app_name,
            secret_ref = excluded.secret_ref, is_public = excluded.is_public, status = 'ok', told = false, sync_note = NULL,
            synced_name = CASE WHEN bot_discord_apps.app_id = excluded.app_id THEN bot_discord_apps.synced_name END,
            synced_avatar = CASE WHEN bot_discord_apps.app_id = excluded.app_id THEN bot_discord_apps.synced_avatar END,
            version = bot_discord_apps.version + 1, updated_at = now()`, [botId, userId, app.appId, app.botUserId, app.name, ref, app.isPublic]);
      } catch (err) {
        await sweep(userId);
        if (err.code === '23505') throw new Refused('app_taken');
        throw err;
      }
      await sweep(userId);
      return { appName: app.name, isPublic: app.isPublic };
    },
    /** Back to the shared archie. Its connection closes within a few seconds. */
    async remove(userId, botName) {
      const botId = await botOf(userId, botName);
      await this.drop(userId, botId);
    },
    /** For a bot that is gone as well. */
    async drop(userId, botId) {
      await db.query('DELETE FROM bot_discord_apps WHERE bot_id = $1 AND user_id = $2', [botId, userId]);
      await sweep(userId);
    },
  };
}
