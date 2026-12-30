-- A web page the owner sent along with a message, from the browser extension: { title, url, text, part?, cut? }. The gateway never sees it: the worker
-- gives it to the bot as background, and archie's page shows its title and address. None of the services can change it once it is written.
ALTER TABLE page_messages ADD COLUMN page jsonb CHECK (page IS NULL OR (mine AND bot_id IS NOT NULL AND jsonb_typeof(page) = 'object'));
CREATE INDEX page_messages_pages_idx ON page_messages (created_at) WHERE page ? 'text';
-- What the page said is kept for 7 days, for a run that had to wait. Its title and address stay with the message.
CREATE FUNCTION page_texts_sweep() RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE page_messages SET page = page - 'text' WHERE page ? 'text' AND created_at < now() - interval '7 days';
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.page_texts_sweep() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.page_texts_sweep() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.page_texts_sweep() TO %I', s, 'archie_worker');
END
$grants$;
