DROP TRIGGER bots_suggested_forget ON bots;
DROP TRIGGER asked_changes_suggested ON asked_changes;
DROP FUNCTION suggestions_set(uuid, boolean, text);
DROP FUNCTION suggestion_propose(uuid, uuid, uuid, text, jsonb, text, text);
DROP FUNCTION suggestion_stop(uuid, uuid, text, text, text, text, text);
DROP FUNCTION suggested_came();
DROP FUNCTION suggested_forget();
DELETE FROM asked_changes WHERE suggests IS NOT NULL;
ALTER TABLE asked_changes DROP CONSTRAINT asked_changes_from_check, DROP COLUMN suggests, ALTER COLUMN run_id SET NOT NULL;
DROP TABLE suggested;
DROP TABLE suggestions;
-- What they took of the plan still counts: as what a bot does by itself.
UPDATE usage_events SET used_for = 'check_in' WHERE used_for = 'suggest';
ALTER TABLE usage_events DROP CONSTRAINT usage_events_used_for_check, ADD CONSTRAINT usage_events_used_for_check CHECK (used_for IN ('guest', 'join', 'check_in'));