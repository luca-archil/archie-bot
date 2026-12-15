-- Step 4 (feat/provision): one sandbox and one home disk per user (plan decision 6).
-- These ids are provisioning's ownership records: only resources recorded here are ever stopped,
-- remounted or deleted. bots.sandbox_id (from 0001, one sandbox per bot) is no longer used.
ALTER TABLE users ADD COLUMN home_disk_id text UNIQUE;
ALTER TABLE users ADD COLUMN sandbox_id text UNIQUE;

-- Runs sent to a sandbox and not yet confirmed over. Written before the exec, removed only on evidence from that
-- same sandbox, so a restarted worker still knows what may be running. No cascade on purpose: a user or bot with
-- an open launch can't be deleted until it is settled.
CREATE TABLE run_launches (
  handle      uuid PRIMARY KEY,   -- names the run's cgroup (packages/provision/sandbox/run-group)
  user_id     uuid NOT NULL REFERENCES users(id),
  bot_id      uuid NOT NULL,
  sandbox_id  text NOT NULL,      -- where it was launched, even if users.sandbox_id changes later
  run_id      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id)
);
CREATE INDEX run_launches_user_idx ON run_launches (user_id);
