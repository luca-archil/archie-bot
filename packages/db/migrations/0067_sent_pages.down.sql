CREATE OR REPLACE FUNCTION page_messages_sweep() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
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
  EXECUTE format('ALTER FUNCTION %I.page_messages_sweep() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.page_messages_sweep() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.page_messages_sweep() TO %I', s, 'archie_worker');
END
$grants$;

ALTER TABLE page_messages DROP COLUMN page;
