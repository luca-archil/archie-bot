DO $grants$
BEGIN
  EXECUTE format('REVOKE INSERT ON %I.threads FROM archie_worker', current_schema());
END
$grants$;
-- The version before doesn't know which session has mail in it, so none of those goes on.
UPDATE threads SET session_id = NULL WHERE mail;
ALTER TABLE threads DROP COLUMN mail, DROP COLUMN told;
ALTER TABLE talk DROP COLUMN in_chat;
