/** Where somebody's bots have an app of their own that works: bot id -> 'discord', 'slack' or both. @returns {Promise<Map<string, Set<string>>>} */
export async function ownAppsOf(db, userId) {
  const { rows } = await db.query(`SELECT bot_id, 'discord' AS service FROM bot_discord_apps WHERE user_id = $1 AND status = 'ok'
    UNION ALL SELECT bot_id, 'slack' FROM bot_slack_apps WHERE user_id = $1 AND status = 'ok'`, [userId]);
  const apps = new Map();
  for (const r of rows) apps.set(r.bot_id, (apps.get(r.bot_id) ?? new Set()).add(r.service));
  return apps;
}

/** Does this bot's own app there work? In a transaction: it stays so until that is over, or is found gone. @param {{ userId: string, botId: string, service: 'discord'|'slack' }} o */
export const holdOwnApp = async (tx, { userId, botId, service }) => (await tx.query('SELECT bot_own_app_hold($1, $2, $3) AS works', [userId, botId, service])).rows[0].works;
