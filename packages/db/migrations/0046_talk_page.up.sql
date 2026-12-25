-- What the owner said to this bot and got back, with id. Of what somebody else said, or the bot wrote by itself in a channel (it can be about what
-- others said there), only where and when: no id and no text.
CREATE FUNCTION bot_talk_list(p_user uuid, p_bot uuid) RETURNS TABLE (place text, id text, said text, answer text, at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT t.place, CASE WHEN o.own THEN t.id::text END, CASE WHEN o.own THEN t.said END, CASE WHEN o.own THEN t.answer END, t.created_at
  FROM talk t, LATERAL (SELECT t.place = 'private' OR (t.who IS NULL AND t.said IS NOT NULL) AS own) o
  WHERE t.user_id = p_user AND t.bot_id = p_bot AND t.created_at > now() - interval '30 days' ORDER BY t.id DESC LIMIT 301;
$f$;

-- Removes one of the owner's own exchanges; with no id everything of a place; with no place either, all of it. The bot is locked first: that waits
-- for a run that is being saved right now. Then the mark: what is still being answered can have been told what goes, so neither that answer nor its
-- session is kept (botSince in apps/worker/src/talk.js). For the same reason every conversation with the bot starts a new session at its next
-- message, all in one step. One exchange that isn't there (any more) changes nothing.
CREATE FUNCTION bot_talk_remove(p_user uuid, p_bot uuid, p_place text, p_id bigint) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT 1 FROM bots WHERE user_id = p_user AND id = p_bot FOR NO KEY UPDATE;
  WITH gone AS (
    DELETE FROM talk t WHERE t.user_id = p_user AND t.bot_id = p_bot AND (t.place = p_place OR (p_place IS NULL AND p_id IS NULL))
      AND (p_id IS NULL OR (t.id = p_id AND (t.place = 'private' OR (t.who IS NULL AND t.said IS NOT NULL)))) RETURNING 1
  ), marked AS (
    UPDATE bots SET forgot_at = clock_timestamp() WHERE user_id = p_user AND id = p_bot AND (p_id IS NULL OR EXISTS (SELECT 1 FROM gone)) RETURNING id)
  UPDATE threads SET session_id = NULL FROM marked WHERE threads.user_id = p_user AND threads.bot_id = marked.id AND threads.session_id IS NOT NULL;
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.bot_talk_list(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_talk_list(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_talk_list(uuid, uuid) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.bot_talk_remove(uuid, uuid, text, bigint) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_talk_remove(uuid, uuid, text, bigint) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_talk_remove(uuid, uuid, text, bigint) TO %I', s, 'archie_web');
END
$grants$;
