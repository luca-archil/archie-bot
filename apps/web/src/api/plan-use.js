// Which bot, and which plan of a bot, used how much of the person's Claude account in the last days, on their Claude plan and an API key alike (packages/db/src/plan-use.js). Shares only, as
// Claude doesn't say how much of a plan is used. Words come only from a plan that is still there.

export const PLAN_USE_DAYS = 7;
const TEXT_MAX = 200;

const USED = `SELECT CASE WHEN b.deleted_at IS NULL THEN u.bot_id::text END AS bot, coalesce(u.used_for, CASE WHEN r.trigger_kind = 'hook' AND r.event ? 'passed' THEN 'passed' END, r.trigger_kind, 'message') AS kind, t.id::text AS plan,
    left(t.spec->>'prompt', ${TEXT_MAX}) AS text, sum(u.weight)::float8 AS weight, count(DISTINCT u.run_id)::int AS times
  FROM usage_events u LEFT JOIN bots b ON b.id = u.bot_id LEFT JOIN runs r ON r.id = u.run_id LEFT JOIN triggers t ON t.id = r.trigger_id AND b.deleted_at IS NULL
  WHERE u.user_id = $1 AND u.kind = 'model_tokens' AND u.weight > 0 AND u.recorded_at > now() - make_interval(days => $2) GROUP BY 1, 2, 3, 4`;

/** @type {Record<string, import('@archie/core').ApiHandler>} */
export const planUse = {
  // since: when counting began, if that is within these days. bots: most first, bot null for all that are deleted. share: of all of it, 0 to 1.
  // times: how many runs. Not for the rest, where one message can take more than one answer of Claude.
  'POST /api/plan-use': async (user, _, { db, claim }) => {
    const { rows } = await db.query(USED, [user.id, PLAN_USE_DAYS]);
    const { rows: [{ since }] } = await db.query('SELECT CASE WHEN min(recorded_at) > now() - make_interval(days => $2) THEN min(recorded_at) END AS since FROM usage_events WHERE user_id = $1 AND weight IS NOT NULL', [user.id, PLAN_USE_DAYS]);
    await claim();
    const all = rows.reduce((n, r) => n + r.weight, 0);
    const bots = new Map();
    for (const { bot, kind, plan, text, weight, times } of rows) {
      const b = bots.get(bot) ?? { bot, weight: 0, for: [] };
      bots.set(bot, b);
      b.weight += weight;
      if (bot) b.for.push({ kind, ...(plan && { plan }), ...(text && { text }), weight, ...(times && { times }) });
    }
    const shared = (list) => list.sort((a, b) => b.weight - a.weight).map(({ weight, ...rest }) => ({ ...rest, share: weight / all }));
    return { days: PLAN_USE_DAYS, since, bots: shared([...bots.values()]).map((b) => ({ ...b, for: shared(b.for) })) };
  },
};
