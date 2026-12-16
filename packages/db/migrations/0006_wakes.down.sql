DROP FUNCTION change_wake_trigger(uuid, text, text, text, uuid, timestamptz, timestamptz, jsonb, timestamptz);
DROP TABLE wake_command_results;
DROP TABLE background_run_days;
ALTER TABLE runs DROP COLUMN background_budget_day;
ALTER TABLE triggers DROP COLUMN watch_claim;
