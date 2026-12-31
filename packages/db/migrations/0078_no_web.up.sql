-- A bot whose owner doesn't want it to search the web, for them or for others. Every bot there is goes on as it was.
ALTER TABLE bots ADD COLUMN no_web boolean NOT NULL DEFAULT false;

-- Going back to a release from before this choice must not bring the search back. Each release that goes by the choice says so with every
-- start it puts on record; an older one can't, so for such a bot its start is refused before anything runs. Other bots go on.
ALTER TABLE run_launches ADD COLUMN heeds_no_web boolean NOT NULL DEFAULT false;
CREATE FUNCTION run_launches_no_web() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE off boolean;
BEGIN
  EXECUTE format('SELECT no_web FROM %I.bots WHERE id = $1', TG_TABLE_SCHEMA) INTO off USING NEW.bot_id;
  IF off THEN RAISE EXCEPTION 'this release can''t keep a bot from the web'; END IF;
  RETURN NEW;
END
$f$;
REVOKE ALL ON FUNCTION run_launches_no_web() FROM PUBLIC;
CREATE TRIGGER run_launches_no_web BEFORE INSERT ON run_launches FOR EACH ROW WHEN (NEW.bot_id IS NOT NULL AND NOT NEW.heeds_no_web) EXECUTE FUNCTION run_launches_no_web();
