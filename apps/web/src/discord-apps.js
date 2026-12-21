import { dbError } from '@archie/db';
// A bot's own Discord app: its owner makes the app in Discord's developer portal and pastes its bot token here. The token
// is sealed in its own vault (ARCHIE_DISCORD_KEY, not the connector vault) under a name made from owner, bot, app and
// generation. Only this process writes there. Nothing here returns the token, and nothing logs it.
//
// The generation is bot_discord_apps.version. A new token, and an unlink, each take a new one; whatever was made for an older
// one (a live connection, a reply, a profile change) finds out with fence() and stops.
import { tokenName } from '@archie/discord';
import { Refused } from './onboarding.js';

/**
 * Asks, at the moment something is sent to Discord for an app (every request and retry, the live connection, every message
 * taken in), whether its generation is still the current one. Nothing is remembered but a "no": that is for good.
 * @returns {() => Promise<void>}   throws a refusal when it is over
 */
export function appFence(db, { botId, gen }) {
  let over = false;
  const refuse = () => Object.assign(new Error('this Discord app was changed or removed'), { refused: true, fenced: true });
  return async () => {
    if (over) throw refuse();
    // The owner and the bot are read live too: an account that is going, or a bot that is gone, sends nothing, before any job runs.
    const { rows } = await db.query(`SELECT 1 FROM bot_discord_apps a JOIN users u ON u.id = a.user_id JOIN bots b ON b.id = a.bot_id
      WHERE a.bot_id = $1 AND a.version = $2 AND a.status = 'ok' AND u.deleting_at IS NULL AND b.deleted_at IS NULL`, [botId, gen]);
    if (!rows.length) { over = true; throw refuse(); }
  };
}

// Marks the tokens that rows now point at as retired, in the very statement that unlinks them (user and bot are placeholders).
const retire = (user, bot) => `UPDATE discord_secrets s SET state = 'retired' FROM bot_discord_apps b WHERE b.user_id = ${user}${bot ? ` AND b.bot_id = ${bot}` : ''}
  AND b.status <> 'disabled' AND s.state = 'active' AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version RETURNING 1`;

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
    const { rows } = await db.query(`UPDATE discord_secrets s SET closed = true WHERE ${userId ? 's.user_id = $1 AND' : '$1::uuid IS NULL AND'}
      NOT EXISTS (SELECT 1 FROM bot_discord_apps b WHERE b.status <> 'disabled' AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version)
      AND (s.state IN ('abandoned', 'retired') OR (s.state = 'pending' AND s.created_at < now() - $2 * interval '1 millisecond')
        OR (s.state = 'active' AND s.created_at < now() - interval '1 day'))
      RETURNING ref, user_id`, [userId ?? null, pendingMs]);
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
  /** Unlinked first (every older generation stops, and none comes back: the next one is a new number), then the token is deleted, then the row. */
  async function drop(userId, botId, { sweeping = true } = {}) {
    await db.query(`WITH retire AS (${retire('$2', '$1')})
      UPDATE bot_discord_apps SET status = 'disabled', version = nextval('discord_app_generation'), updated_at = now() WHERE bot_id = $1 AND user_id = $2`, [botId, userId]);
    if (sweeping) await sweep(userId);
  }

  return {
    sweep,
    /** Give a bot its own app, or a new token for it. @returns {Promise<{ appName: string, isPublic: boolean }>} */
    async set(userId, botName, token) {
      // Only where the programs are proven to run as separate users (see deploy/isolate.js); removing is always allowed.
      if (!vault || !attach) throw new Refused('discord_off');
      const botId = await botOf(userId, botName);
      const secret = String(token ?? '').trim();
      let app;
      try { app = await inspect(secret); } catch (err) {
        log('discord token refused', { error: err.refused || err.code ? String(err.code ?? 'refused') : 'unreachable' });
        throw new Refused(err.refused ? 'bad_token' : 'discord_unreachable');
      }
      if (reserved.appIds?.includes(app.appId) || reserved.botUserIds?.includes(app.botUserId)) throw new Refused('reserved_app');
      const { rows: [was] } = await db.query('SELECT version, app_id, sync_profile FROM bot_discord_apps WHERE bot_id = $1 AND user_id = $2', [botId, userId]);
      // A generation of its own for this attempt, never used before and never again, and so a name of its own in the vault.
      const { rows: [{ gen }] } = await db.query("SELECT nextval('discord_app_generation')::int AS gen");
      const ref = tokenName({ userId, botId, appId: app.appId, gen });
      // Pending on record before it is in the vault, so an account deletion or a crash finds it. No row points at it yet.
      const { rows: [saved] } = await db.query(
        "INSERT INTO discord_secrets (ref, user_id, state) SELECT $2, id, 'pending' FROM users WHERE id = $1 AND deleting_at IS NULL FOR SHARE RETURNING 1", [userId, ref]);
      if (!saved) throw new Refused('changed');
      const lose = async (code) => {
        await db.query("UPDATE discord_secrets SET state = 'abandoned' WHERE ref = $1", [ref]);
        await sweep(userId).catch((err) => log('discord token sweep failed', dbError(err)));
        throw new Refused(code);
      };
      const written = await vault.set(ref, secret, { allowed: async () => (await db.query('SELECT 1 FROM discord_secrets WHERE ref = $1 AND NOT closed', [ref])).rows.length === 1 });
      if (!written) return lose('changed');
      let done;
      try {
        // One statement: the secret's row is locked (so a sweep waits, and finds it active), the generation that was read is
        // still the one on record, and the owner and bot still exist; only then is the app row written, this token made
        // active and the one it replaces retired. Anything else changed, and this save is undone.
        const claim = `lock AS (SELECT 1 FROM discord_secrets WHERE ref = $9 AND state = 'pending' AND NOT closed FOR UPDATE)`;
        const after = `, claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = $9 AND EXISTS (SELECT 1 FROM done)),
          old AS (UPDATE discord_secrets SET state = 'retired' WHERE ref = $10 AND EXISTS (SELECT 1 FROM done) RETURNING 1)
          SELECT count(*)::int AS n FROM done`;
        const oldRef = was ? tokenName({ userId, botId, appId: was.app_id, gen: was.version }) : null;
        const params = [botId, userId, app.appId, app.botUserId, app.name, app.isPublic, gen, was?.version ?? null, ref, oldRef];
        ({ rows: [done] } = await db.query(was
          ? `WITH ${claim}, done AS (UPDATE bot_discord_apps SET app_id = $3, bot_user_id = $4, app_name = $5, is_public = $6, status = 'ok', told = false, sync_note = NULL,
              sync_profile = CASE WHEN app_id = $3 AND status <> 'disabled' THEN sync_profile ELSE false END,
              synced_name = CASE WHEN app_id = $3 THEN synced_name END, synced_avatar = CASE WHEN app_id = $3 THEN synced_avatar END,
              version = $7, updated_at = now() WHERE bot_id = $1 AND user_id = $2 AND version = $8
              AND EXISTS (SELECT 1 FROM lock) AND EXISTS (SELECT 1 FROM users WHERE id = $2 AND deleting_at IS NULL) RETURNING 1)${after}`
          : `WITH ${claim}, done AS (INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, is_public, version)
              SELECT b.id, b.user_id, $3, $4, $5, $6, $7 FROM bots b JOIN users u ON u.id = b.user_id
              WHERE b.id = $1 AND b.user_id = $2 AND b.deleted_at IS NULL AND u.deleting_at IS NULL AND $8::int IS NULL
              AND EXISTS (SELECT 1 FROM lock) ON CONFLICT (bot_id) DO NOTHING RETURNING 1)${after}`, params));
      } catch (err) {
        if (err.code === '23505') return lose('app_taken');
        await lose('changed').catch(() => {});
        throw err;
      }
      if (!done?.n) return lose('changed');
      await sweep(userId).catch((err) => log('discord token sweep failed', dbError(err))); // the one this replaced
      return { appName: app.name, isPublic: app.isPublic };
    },
    /** Back to the shared archie. Its connection closes at once, and its token is deleted. */
    async remove(userId, botName) { await drop(userId, await botOf(userId, botName)); },
    /** For a bot that is gone as well. Only unlinks (the worker has no right to write the vault): sweep() finishes it. */
    async disable(userId, botId) { await drop(userId, botId, { sweeping: false }); },
    /** For an account that is going: every app of the user is unlinked now, before anything else is done. */
    async disableAll(userId) {
      await db.query(`WITH retire AS (${retire('$1')})
        UPDATE bot_discord_apps SET status = 'disabled', version = nextval('discord_app_generation'), updated_at = now() WHERE user_id = $1 AND status <> 'disabled'`, [userId]);
    },
    drop(userId, botId) { return drop(userId, botId); },
    /** The owner agrees, or doesn't, that archie sets the app's name and picture. */
    async syncProfile(userId, botName, on) {
      const botId = await botOf(userId, botName);
      const { rowCount } = await db.query("UPDATE bot_discord_apps SET sync_profile = $3, sync_note = NULL, updated_at = now() WHERE bot_id = $1 AND user_id = $2 AND status <> 'disabled'", [botId, userId, !!on]);
      if (!rowCount) throw new Refused('no_such_bot');
    },
  };
}
