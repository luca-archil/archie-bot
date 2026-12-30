-- Every link stops, also ones that are paused. What came in and hasn't started doesn't any more; what did keeps its place as something the bot did by itself.
DROP TABLE hooks;
UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL WHERE trigger_kind = 'hook' AND status = 'queued';
UPDATE runs SET trigger_kind = 'watch' WHERE trigger_kind = 'hook';
DELETE FROM triggers WHERE kind = 'hook';
ALTER TABLE background_run_days DROP COLUMN hooks;
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch'));
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch'));
