-- Files the owner sends with a message on the page. files: what they are, [{ id, name, type, size }], which stays with the message.
ALTER TABLE page_messages ADD COLUMN files jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(files) = 'array');
-- What is in them. No other service has it, so it is kept here until the message is answered (page_files_sweep).
CREATE TABLE page_files (
  id         uuid PRIMARY KEY,
  message_id bigint NOT NULL REFERENCES page_messages (id) ON DELETE CASCADE,
  bytes      bytea NOT NULL CHECK (octet_length(bytes) <= 10485760)
);
CREATE INDEX page_files_message_idx ON page_files (message_id);

-- The rights runtime.js gives: the page puts them there and can't read them back, the worker reads them, the gateway neither.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT INSERT ON %I.page_files TO archie_web', s);
  EXECUTE format('GRANT SELECT ON %I.page_files TO archie_worker', s);
END
$rights$;

-- As in 0055, and what the owner's own message came with.
DROP FUNCTION page_inbox_take();
CREATE FUNCTION page_inbox_take() RETURNS TABLE (id text, action text, late boolean, message text, "user" uuid, bot uuid, text text, files jsonb)
LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE page_inbox i SET taken_at = now() FROM page_messages m WHERE m.id = i.message_id AND i.id = (
      SELECT n.id FROM page_inbox n WHERE n.taken_at IS NULL OR n.taken_at < now() - interval '1 minute' ORDER BY n.id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING i.id::text, CASE WHEN m.buttons <> '[]' THEN i.action END, i.created_at < now() - interval '10 minutes', m.id::text, m.user_id, m.bot_id, CASE WHEN m.mine AND i.action IS NULL THEN m.text END,
      CASE WHEN m.mine AND i.action IS NULL THEN m.files ELSE '[]' END;
$f$;

-- As in 0055, and a message that is being worked on stays: what is in its files would go with it.
DROP FUNCTION page_messages_sweep();
CREATE FUNCTION page_messages_sweep() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old bigint[];
BEGIN
  old := ARRAY(SELECT m.id FROM page_messages m JOIN (SELECT o.id, row_number() OVER (PARTITION BY o.user_id, o.bot_id ORDER BY o.id DESC) AS n FROM page_messages o) k ON k.id = m.id
    WHERE k.n > 300 AND (m.buttons = '[]' OR m.created_at < now() - interval '30 days') FOR UPDATE OF m SKIP LOCKED);
  DELETE FROM page_messages m WHERE m.id = ANY (old) AND NOT EXISTS (SELECT 1 FROM page_inbox i WHERE i.message_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.user_id = m.user_id AND r.status IN ('queued', 'running') AND r.reply_to->>'surface' = 'web' AND r.reply_to->'react'->>'messageId' = m.id::text);
END
$f$;

-- For the worker, every few seconds: what is in a file goes once nothing is to be done with its message any more, and after a day in any case. The gateway writes
-- the run before it takes the message out of the inbox, so there is no moment without either. After ten minutes in the inbox a message is not acted on (listen in apps/web/src/page-chat.js).
CREATE FUNCTION page_files_sweep() RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  DELETE FROM page_files f USING page_messages m WHERE m.id = f.message_id
    AND (m.created_at < now() - interval '1 day' OR NOT EXISTS (SELECT 1 FROM page_inbox i WHERE i.message_id = m.id AND i.created_at > now() - interval '15 minutes')
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.user_id = m.user_id AND r.status IN ('queued', 'running') AND r.reply_to->>'surface' = 'web' AND r.reply_to->'react'->>'messageId' = m.id::text));
$f$;

-- For the page, which can't read them: how much of them there is now, so that it takes in no more than there is room for.
CREATE FUNCTION page_files_size() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER AS $f$ SELECT coalesce(sum(octet_length(bytes)), 0)::bigint FROM page_files $f$;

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
  EXECUTE format('ALTER FUNCTION %I.page_files_sweep() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.page_files_sweep() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.page_files_sweep() TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.page_files_size() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.page_files_size() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.page_files_size() TO %I', s, 'archie_web');
END
$grants$;
