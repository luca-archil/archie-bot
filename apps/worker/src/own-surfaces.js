// Replies of a bot with its own Discord app go out through that app: its token is read from the vault, and the surface is
// REST only (it never listens; the gateway does that). Found by the `via` of a place to answer, discord:<app id>, and kept
// until the token changes. A removed or broken app has no surface, and nothing is sent through the shared bot instead.
import { createDiscord, tokenName } from '@archie/discord';
import { appFence } from '@archie/web';

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ get: (name: string) => Promise<string|null> }|null} o.vault   the Discord vault
 * @param {Record<string, object>} o.surfaces   the worker's: the shared ones, and discord:<app id> as they are needed
 * @param {(event: string, fields?: object) => void} [o.log]
 * @param {typeof createDiscord} [o.make]
 * @returns {(to: { surface: string, via?: string }) => Promise<object|undefined>}   the surface that answers there
 */
export function ownSurfaces({ db, vault, surfaces, log = () => {}, make = createDiscord, fetch }) {
  const made = new Map(); // via -> the generation it was made for
  return async (to) => {
    const via = to?.via;
    if (!via) return surfaces[to?.surface];
    // The place to answer names its owner, bot, app and generation: all four must still be the current ones.
    const { rows } = await db.query(
      `SELECT a.bot_id, a.user_id, a.app_id, a.bot_user_id, a.version FROM bot_discord_apps a JOIN bots b ON b.id = a.bot_id
       WHERE 'discord:' || a.app_id = $1 AND a.status = 'ok' AND b.deleted_at IS NULL AND a.bot_id::text = $2 AND a.user_id::text = $3 AND a.version = $4`,
      [via, String(to.botId), String(to.userId), Number(to.gen)]);
    const row = rows[0];
    if (!row) { if (made.has(via)) { delete surfaces[via]; made.delete(via); } return undefined; }
    if (surfaces[via] && made.get(via) === row.version) return surfaces[via];
    const token = await vault?.get(tokenName({ userId: row.user_id, botId: row.bot_id, appId: row.app_id, gen: row.version })).catch(() => null);
    if (!token) { delete surfaces[via]; made.delete(via); log('no token for a discord app', { bot: row.bot_id }); return undefined; }
    surfaces[via] = make({
      appId: row.app_id, botToken: token, log, fetch,
      own: { botId: row.bot_id, userId: row.user_id, gen: row.version, botUserId: row.bot_user_id, fence: appFence(db, { botId: row.bot_id, gen: row.version }) },
    });
    made.set(via, row.version);
    return surfaces[via];
  };
}
