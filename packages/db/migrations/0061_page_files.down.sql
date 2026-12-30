DROP FUNCTION page_files_size();
DROP FUNCTION page_files_sweep();
DROP TABLE page_files;
DROP FUNCTION page_messages_sweep();
DROP FUNCTION page_inbox_take();
ALTER TABLE page_messages DROP COLUMN files;
CREATE FUNCTION page_inbox_take() RETURNS TABLE (id text, action text, late boolean, message text, "user" uuid, bot uuid, text text)
LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE page_inbox i SET taken_at = now() FROM page_messages m WHERE m.id = i.message_id AND i.id = (
      SELECT n.id FROM page_inbox n WHERE n.taken_at IS NULL OR n.taken_at < now() - interval '1 minute' ORDER BY n.id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING i.id::text, CASE WHEN m.buttons <> '[]' THEN i.action END, i.created_at < now() - interval '10 minutes', m.id::text, m.user_id, m.bot_id, CASE WHEN m.mine AND i.action IS NULL THEN m.text END;
$f$;
CREATE FUNCTION page_messages_sweep() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old bigint[];
BEGIN
  old := ARRAY(SELECT m.id FROM page_messages m JOIN (SELECT o.id, row_number() OVER (PARTITION BY o.user_id, o.bot_id ORDER BY o.id DESC) AS n FROM page_messages o) k ON k.id = m.id
    WHERE k.n > 300 AND (m.buttons = '[]' OR m.created_at < now() - interval '30 days') FOR UPDATE OF m SKIP LOCKED);
  DELETE FROM page_messages m WHERE m.id = ANY (old) AND NOT EXISTS (SELECT 1 FROM page_inbox i WHERE i.message_id = m.id);
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.page_inbox_take() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.page_inbox_take() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.page_inbox_take() TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.page_messages_sweep() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.page_messages_sweep() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.page_messages_sweep() TO %I', s, 'archie_worker');
END
$grants$;
