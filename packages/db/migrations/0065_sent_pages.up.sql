-- A web page the owner sent along with a message, from the browser extension: { title, url, text, part?, cut? }. The gateway never sees it: the worker
-- gives it to the bot as background, and archie's page shows its title and address. None of the services can change it once it is written.
ALTER TABLE page_messages ADD COLUMN page jsonb CHECK (page IS NULL OR (mine AND bot_id IS NOT NULL AND jsonb_typeof(page) = 'object'));
CREATE INDEX page_messages_pages_idx ON page_messages (created_at) WHERE page ? 'text';
-- What the page said is kept for 7 days, for a run that had to wait. Its title and address stay with the message.
CREATE OR REPLACE FUNCTION page_messages_sweep() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old bigint[];
BEGIN
  old := ARRAY(SELECT m.id FROM page_messages m JOIN (SELECT o.id, row_number() OVER (PARTITION BY o.user_id, o.bot_id ORDER BY o.id DESC) AS n FROM page_messages o) k ON k.id = m.id
    WHERE k.n > 300 AND (m.buttons = '[]' OR m.created_at < now() - interval '30 days') FOR UPDATE OF m SKIP LOCKED);
  DELETE FROM page_messages m WHERE m.id = ANY (old) AND NOT EXISTS (SELECT 1 FROM page_inbox i WHERE i.message_id = m.id);
  UPDATE page_messages SET page = page - 'text' WHERE page ? 'text' AND created_at < now() - interval '7 days';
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

