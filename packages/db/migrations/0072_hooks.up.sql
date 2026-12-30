-- A private link that wakes a bot when another service posts to it (packages/triggers/src/hooks.js).
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch', 'hook'));
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch', 'hook'));

-- How many came in that way in a day, and how many of the runs it started were such: they get only a part of it, so that whoever has a link can't use up the bot's own.
ALTER TABLE background_run_days ADD COLUMN hooks integer NOT NULL DEFAULT 0 CHECK (hooks >= 0),
  ADD COLUMN hooks_started integer NOT NULL DEFAULT 0 CHECK (hooks_started >= 0);

-- The link itself is kept nowhere: only what it hashes to, and only web reads that.
CREATE TABLE hooks (
  trigger_id  uuid PRIMARY KEY REFERENCES triggers (id) ON DELETE CASCADE,
  secret_hash text NOT NULL UNIQUE CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- The rights runtime.js gives.
DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.hooks TO archie_web', current_schema());
END
$rights$;
