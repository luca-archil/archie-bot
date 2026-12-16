-- A watch reserves its next check before doing network I/O. The claim fences
-- a late response after a pause, delete, restart or later check.
ALTER TABLE triggers ADD COLUMN watch_claim uuid;
ALTER TABLE runs ADD COLUMN background_budget_day date;

-- A durable per-bot count keeps concurrent workers and queued work from
-- previous days under the daily cap, regardless of run retention.
CREATE TABLE background_run_days (
  bot_id uuid NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  day date NOT NULL,
  enqueued integer NOT NULL DEFAULT 0 CHECK (enqueued BETWEEN 0 AND 20),
  started integer NOT NULL DEFAULT 0 CHECK (started BETWEEN 0 AND 20),
  notified_at timestamptz,
  PRIMARY KEY (bot_id, day)
);

CREATE INDEX background_run_days_pending_idx ON background_run_days (day, bot_id)
  WHERE started = 20 AND notified_at IS NULL;
