-- It does everywhere again what its owner lets it for other people: the version before knows no other way.
CREATE OR REPLACE FUNCTION quiet_message() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE quiet boolean;
BEGIN
  EXECUTE format('SELECT %I.quiet_there($1)', TG_TABLE_SCHEMA) INTO quiet USING NEW.reply_to;
  IF quiet THEN
    NEW.status := 'dropped';
    IF TG_TABLE_NAME = 'guest_messages' THEN NEW.text := '-'; END IF; -- it can't be empty
  END IF;
  RETURN NEW;
END
$f$;
CREATE OR REPLACE FUNCTION quiet_forget() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  DELETE FROM quiet_channels WHERE bot_id = NEW.id;
  DELETE FROM quiet_new WHERE bot_id = NEW.id;
  RETURN NULL;
END
$f$;
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.quiet_forget() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.quiet_forget() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
END
$grants$;
DROP FUNCTION only_there(jsonb);
DROP TABLE channel_limits;
