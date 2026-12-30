// "Stop" for a run in progress: a mark on it (migration 0064). Whoever has the run ends it, is sure that it is over, and tells its owner (worker.js).

/**
 * Marks what a bot is doing for its owner: the run that is going on, else their oldest message that waits. Asked again it is the same one, never the next.
 * run: only this one. surface: only what was asked there. at: only what was asked in that place: the channel, or with a threadId that conversation in it, and through the same app (via, gen).
 * @param {{ query: Function }} q
 * @param {{ userId: string, botId: string, run?: string|null, surface?: string|null, at?: { surface: string, workspaceId: string, channelId: string, threadId?: string|null, via?: string, gen?: string|number }|null }} o
 * @returns {Promise<boolean>} was there one
 */
export async function askStop(q, { userId, botId, run = null, surface = null, at = null }) {
  const { rows } = await q.query(`UPDATE runs SET stop_asked_at = now() WHERE status IN ('queued', 'running') AND id = (SELECT id FROM runs
      WHERE user_id = $1 AND bot_id = $2 AND (status = 'running' OR (status = 'queued' AND reply_to IS NOT NULL))
        AND ($3::text IS NULL OR id::text = $3) AND ($4::text IS NULL OR reply_to->>'surface' = $4)
        AND ($5::jsonb IS NULL OR (reply_to->>'workspaceId' = $5->>'workspaceId' AND reply_to->>'channelId' = $5->>'channelId' AND reply_to->>'via' IS NOT DISTINCT FROM $5->>'via' AND reply_to->>'gen' IS NOT DISTINCT FROM $5->>'gen'
          AND ($5->>'threadId' IS NULL OR reply_to->>'threadId' = $5->>'threadId')))
      ORDER BY status = 'running' DESC, created_at, id LIMIT 1) RETURNING id`, [userId, botId, run, at?.surface ?? surface,
    at && JSON.stringify({ workspaceId: at.workspaceId, channelId: at.channelId, threadId: at.threadId, via: at.via, gen: at.gen })]);
  return rows.length > 0;
}
