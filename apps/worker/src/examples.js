// The answers an owner taught their bot for everybody ("when asked this, answer like this"). What shows that they allowed one is the change they
// pressed Allow for (asked_changes: only their own press makes it 'done'), which is kept for as long as that answer is in the bot's instructions.

/** For a query on bots b: the pairs its owner allowed, also those that are not in its instructions any more. */
export const EXAMPLES = `ARRAY(SELECT e FROM asked_changes ac, jsonb_array_elements_text(ac.changes->'examples') e WHERE ac.bot_id = b.id AND ac.user_id = b.user_id AND ac.status = 'done') AS examples`;

/** Of one allowed change, the pairs that are in the bot's instructions now. */
const IN_USE = `ARRAY(SELECT e FROM bots b, jsonb_array_elements_text(asked_changes.changes->'examples') e
  WHERE b.id = asked_changes.bot_id AND b.deleted_at IS NULL AND strpos(E'\\n' || b.job || E'\\n', E'\\n' || e || E'\\n') > 0)`;

/** An allowed answer that was taken out of the instructions isn't allowed any more, each by itself. What was asked is not kept after a day: only the answers in use are. */
export async function clearAsked(rows) {
  const old = "created_at < now() - interval '1 day'";
  await rows(`UPDATE asked_changes SET changes = jsonb_set(changes, '{examples}', to_jsonb(${IN_USE})) WHERE status = 'done' AND jsonb_array_length(changes->'examples') > cardinality(${IN_USE})`);
  await rows(`UPDATE asked_changes SET says = '', changes = jsonb_build_object('examples', changes->'examples') WHERE status = 'done' AND ${old} AND says <> '' AND jsonb_array_length(changes->'examples') > 0`);
  await rows(`DELETE FROM asked_changes WHERE status <> 'pending' AND ${old} AND (status = 'done' AND jsonb_array_length(changes->'examples') > 0) IS NOT TRUE`);
}
