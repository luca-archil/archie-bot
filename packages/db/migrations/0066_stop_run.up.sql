-- Its owner asked for this run to be stopped (packages/db/src/stop-run.js). The worker that has it ends it and says so; a waiting one is taken at once for that.
ALTER TABLE runs ADD COLUMN stop_asked_at timestamptz;
