// The answers an owner taught their bot for everybody ("when asked this, answer like this"). What shows that they allowed one is the change they
// pressed Allow for (asked_changes: only their own press makes it 'done'), which is kept for as long as that answer is in the bot's instructions.

/** For a query on bots b: the pairs its owner allowed, also those that are not in its instructions any more. */
export const EXAMPLES = `ARRAY(SELECT e FROM asked_changes ac, jsonb_array_elements_text(ac.changes->'examples') e WHERE ac.bot_id = b.id AND ac.user_id = b.user_id AND ac.status = 'done') AS examples`;

const IN_USE = `status = 'done' AND EXISTS (SELECT 1 FROM bots b, jsonb_array_elements_text(asked_changes.changes->'examples') e
  WHERE b.id = asked_changes.bot_id AND b.deleted_at IS NULL AND strpos(E'\\n' || b.job || E'\\n', E'\\n' || e || E'\\n') > 0)`;

/** What was asked is not kept after a day, but for the taught answers that are in use: of those only the pairs. */
export async function clearAsked(rows) {
  const old = "status <> 'pending' AND created_at < now() - interval '1 day'";
  await rows(`UPDATE asked_changes SET says = '', changes = jsonb_build_object('examples', changes->'examples') WHERE ${old} AND says <> '' AND ${IN_USE}`);
  await rows(`DELETE FROM asked_changes WHERE ${old} AND NOT (${IN_USE})`);
}
