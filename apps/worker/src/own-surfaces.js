// Replies of a bot with its own Discord app go out through that app: its token is read from the vault, and the surface is
// REST only (it never listens; the gateway does that). Found by the `via` of a place to answer, discord:<app id>, and kept
// until the token changes. A removed or broken app has no surface, and nothing is sent through the shared bot instead.
import { createDiscord } from '@archie/discord';

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ get: (name: string) => Promise<string|null> }|null} o.vault
 * @param {Record<string, object>} o.surfaces   the worker's: the shared ones, and discord:<app id> as they are needed
 * @param {(event: string, fields?: object) => void} [o.log]
 * @param {typeof createDiscord} [o.make]
 * @returns {(to: { surface: string, via?: string }) => Promise<object|undefined>}   the surface that answers there
 */
export function ownSurfaces({ db, vault, surfaces, log = () => {}, make = createDiscord, fetch }) {
  const made = new Map(); // via -> version
  return async (to) => {
    const via = to?.via;
    if (!via) return surfaces[to?.surface];
    const { rows } = await db.query(
      `SELECT a.bot_id, a.app_id, a.secret_ref, a.version FROM bot_discord_apps a JOIN bots b ON b.id = a.bot_id
       WHERE 'discord:' || a.app_id = $1 AND a.status = 'ok' AND b.deleted_at IS NULL`, [via]);
    const row = rows[0];
    if (!row) { delete surfaces[via]; made.delete(via); return undefined; }
    if (surfaces[via] && made.get(via) === `${row.bot_id}:${row.version}`) return surfaces[via];
    const token = await vault?.get(row.secret_ref).catch(() => null);
    if (!token) { delete surfaces[via]; made.delete(via); log('no token for a discord app', { bot: row.bot_id }); return undefined; }
    surfaces[via] = make({ appId: row.app_id, botToken: token, own: { botId: row.bot_id }, log, fetch });
    made.set(via, `${row.bot_id}:${row.version}`);
    return surfaces[via];
  };
}
