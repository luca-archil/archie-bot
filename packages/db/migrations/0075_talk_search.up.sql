-- The owner's own exchanges, with all their bots, that have every one of these words: the same ones bot_talk_list gives with their text. Of what
-- somebody else said, or the bot wrote by itself in a channel, nothing: not that it is there, and it takes no other's place. page: it was said in the
-- chat on archie's page (threadOf in apps/worker/src/talk.js). strpos: nothing in a word has a meaning of its own, as it would in a pattern.
CREATE FUNCTION bot_talk_search(p_user uuid, p_words text[]) RETURNS TABLE (bot uuid, place text, page boolean, said text, answer text, at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT t.bot_id, t.place, COALESCE(starts_with(t.thread, 'web:'), false), t.said, t.answer, t.created_at
  FROM talk t JOIN bots b ON b.id = t.bot_id AND b.user_id = p_user AND b.deleted_at IS NULL
  WHERE t.user_id = p_user AND (t.place = 'private' OR (t.who IS NULL AND t.said IS NOT NULL)) AND t.created_at > now() - interval '30 days'
    AND cardinality(p_words) > 0 AND NOT EXISTS (SELECT 1 FROM unnest(p_words) w WHERE strpos(lower(concat_ws(E'\n', t.said, t.answer)), lower(w)) = 0)
  ORDER BY t.id DESC LIMIT 1000;
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.bot_talk_search(uuid, text[]) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_talk_search(uuid, text[]) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_talk_search(uuid, text[]) TO %I', s, 'archie_web');
END
$grants$;
