// What a person's bots used of their Claude plan, for the page to show which bot or plan of a bot uses the most. Numbers only: how much, by which
// bot, and for what. Claude doesn't say how much of a plan something took, so this is only good for comparing one with another.

/** What an answer that isn't a run of the owner's was for: somebody else, joining in, a check-in, or whether there is anything to suggest. */
export const USED_FOR = Object.freeze(['guest', 'join', 'check_in', 'suggest']);
export const USED_FOR_63 = Object.freeze(USED_FOR.slice(0, 3)); // as migration 0063 has it
const among = (list) => `CHECK (used_for IN (${list.map((x) => `'${x}'`).join(', ')}))`;
export const usedForSql = (list) => `ALTER TABLE usage_events DROP CONSTRAINT usage_events_used_for_check, ADD CONSTRAINT usage_events_used_for_check ${among(list)};`;

/** Migration 0063. */
export const planUseSql = () => `-- weight: how much of the plan it took, compared with the others (packages/db/src/plan-use.js). Unknown for what was recorded before this.
-- used_for: what it was for when it wasn't a run, which says that itself.
ALTER TABLE usage_events ADD COLUMN weight numeric CHECK (weight >= 0), ADD COLUMN used_for text ${among(USED_FOR_63)};
`;

// By what the pinned Claude Code (2.1.346) counts for each kind of token, against one that is read for the first time. A long conversation is read
// again with every message, so without this it would seem to use far more than it does. Its own total (total_cost_usd) can't be used: in a
// conversation that goes on it holds the earlier answers too.
const WEIGHTS = { inputTokens: 1, outputTokens: 5, cacheReadTokens: 0.05, cacheCreationTokens: 2 };
const count = (usage, k) => Math.max(0, Number(usage?.[k]) || 0);

/** @param {object} [usage] usageOf() of @archie/runtime-cc */
export const tokensOf = (usage) => Object.keys(WEIGHTS).reduce((n, k) => n + count(usage, k), 0);
export const weightOf = (usage) => Math.round(Object.entries(WEIGHTS).reduce((n, [k, weight]) => n + weight * count(usage, k), 0));

/** For the provisioner's onUse: keeps what an answer next to the runs used. usedFor null: it was part of the run `id`. */
export const keepUse = (db) => async ({ userId, botId, id, usedFor = null, usage }) => {
  if (!tokensOf(usage)) return;
  await db.query(`INSERT INTO usage_events (user_id, bot_id, run_id, kind, quantity, weight, used_for)
    SELECT $1, b.id, CASE WHEN $4::text IS NULL THEN (SELECT r.id FROM runs r WHERE r.id::text = $3 AND r.bot_id = b.id) END, 'model_tokens', $5, $6, $4 FROM bots b WHERE b.id = $2 AND b.user_id = $1`,
  [userId, botId, id, usedFor, tokensOf(usage), weightOf(usage)]);
};
