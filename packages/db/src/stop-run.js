// "Stop" for a run in progress: a mark on it (migration 0064). Whoever has the run ends it, is sure that it is over, and tells its owner (worker.js).

/**
 * Marks what a bot is doing for its owner: the run that is going on, else their oldest message that waits. Asked again it is the same one, never the next.
 * run: only this one. surface, channelId: only what was asked there.
 * @param {{ query: Function }} q
 * @param {{ userId: string, botId: string, run?: string|null, surface?: string|null, channelId?: string|null }} o
 * @returns {Promise<boolean>} was there one
 */
export async function askStop(q, { userId, botId, run = null, surface = null, channelId = null }) {
  const { rows } = await q.query(`UPDATE runs SET stop_asked_at = now() WHERE status IN ('queued', 'running') AND id = (SELECT id FROM runs
      WHERE user_id = $1 AND bot_id = $2 AND (status = 'running' OR (status = 'queued' AND reply_to IS NOT NULL))
        AND ($3::text IS NULL OR id::text = $3) AND ($4::text IS NULL OR reply_to->>'surface' = $4) AND ($5::text IS NULL OR reply_to->>'channelId' = $5)
      ORDER BY status = 'running' DESC, created_at, id LIMIT 1) RETURNING id`, [userId, botId, run, surface, channelId]);
  return rows.length > 0;
}
