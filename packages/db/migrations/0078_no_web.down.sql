-- Without the column every bot searches the web again, and nobody would know who had turned it off: their bots are turned on first.
-- Nobody can turn it off for one more bot, or start one, from before the look until this is through.
LOCK TABLE run_launches, bots IN ACCESS EXCLUSIVE MODE;
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM bots WHERE no_web) THEN RAISE EXCEPTION 'some bots are kept from the web'; END IF;
END
$check$;
DROP TRIGGER run_launches_no_web ON run_launches;
DROP FUNCTION run_launches_no_web();
ALTER TABLE run_launches DROP COLUMN heeds_no_web;
ALTER TABLE bots DROP COLUMN no_web;
