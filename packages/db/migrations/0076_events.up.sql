-- A bot that wakes when an email comes in, somebody asks its owner for a review, or a meeting is near (packages/triggers/src/events.js).
-- What was there at the last look is kept as for a watched page: triggers.last_text, here only ids.
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event'));
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event'));
