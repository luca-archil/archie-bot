-- Every link stops, also ones that are paused. What came in and isn't done ends here, also what a worker has right now: it loses its claim, so it can't put
-- the run back in the queue, where an older worker would take it for a watch. What is done keeps its place as something the bot did by itself.
DROP TABLE hooks;
UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL WHERE trigger_kind = 'hook' AND status IN ('queued', 'running');
UPDATE runs SET trigger_kind = 'watch' WHERE trigger_kind = 'hook';
DELETE FROM triggers WHERE kind = 'hook';
ALTER TABLE background_run_days DROP COLUMN hooks, DROP COLUMN hooks_started;
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch'));
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch'));
