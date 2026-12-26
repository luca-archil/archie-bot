-- The settings form in Slack and Discord shows a bot's personality and greeting as they are, so the gateway may read those two as well
-- (GATEWAY_READS in packages/db/src/runtime.js). It still writes neither: what is sent goes to the worker as a job.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT (personality, greeting) ON %I.bots TO archie_gateway', s);
END
$rights$;
