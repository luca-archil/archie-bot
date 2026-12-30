-- As undoing 0072: all of these stop, and what isn't done ends here, also what a worker has right now, so that no older worker takes it for a watch.
UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL WHERE trigger_kind = 'event' AND status IN ('queued', 'running');
UPDATE runs SET trigger_kind = 'watch' WHERE trigger_kind = 'event';
DELETE FROM triggers WHERE kind = 'event';
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch', 'hook'));
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch', 'hook'));
