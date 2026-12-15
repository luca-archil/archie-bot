-- Step 6 (feat/slack): the queue, chat threads, and locks that hold across processes.

-- One user's sandbox is shared by every worker and by archie web. Runs may overlap; a change (sign-in, new mounts,
-- pause, delete) is alone. Each holder has a lease that it keeps renewing, so a crashed one lets go by itself.
CREATE TABLE user_locks (
  user_id       uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  change_id     uuid,
  change_until  timestamptz,
  runs          jsonb NOT NULL DEFAULT '{}'::jsonb   -- lease id → its end, in ms since the epoch
);
-- The lease a launch belongs to. While it is live, the launch is someone's work in progress, not something to settle.
ALTER TABLE run_launches ADD COLUMN lease_id uuid;

-- Where a run's reply goes: { surface, workspaceId, channelId, threadId }.
ALTER TABLE runs ADD COLUMN reply_to jsonb;
-- The surface's id for the message. Chat services send an event again when we are slow; it makes one run.
ALTER TABLE runs ADD COLUMN dedupe_key text UNIQUE;
ALTER TABLE runs ADD COLUMN attempts integer NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN not_before timestamptz;
ALTER TABLE runs ADD COLUMN worker_id uuid;
ALTER TABLE runs ADD COLUMN lease_until timestamptz;
CREATE INDEX runs_queued_idx ON runs (created_at) WHERE status = 'queued';

-- The bot a person is talking to in a thread, and its Claude Code session.
CREATE TABLE threads (
  surface       text NOT NULL CHECK (surface IN ('slack', 'discord')),
  workspace_id  text NOT NULL DEFAULT '',
  channel_id    text NOT NULL,
  thread_id     text NOT NULL,
  user_id       uuid NOT NULL,
  bot_id        uuid NOT NULL,
  session_id    uuid,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (surface, workspace_id, channel_id, thread_id, user_id),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX threads_bot_idx ON threads (bot_id);

-- Bots to make or delete, asked for in chat. The worker does it and says so in a direct message.
CREATE TABLE chores (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('new_bot', 'delete_bot')),
  args         jsonb NOT NULL,
  tell         jsonb NOT NULL,   -- { surface, workspaceId, externalUserId }
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts     integer NOT NULL DEFAULT 0,
  not_before   timestamptz,
  worker_id    uuid,
  lease_until  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chores_open_idx ON chores (created_at) WHERE status IN ('queued', 'running');
CREATE UNIQUE INDEX chores_one_running_per_user_idx ON chores (user_id) WHERE status = 'running';

-- Events answered without a run (a sign-in link, "which bot?"), so a repeated one isn't answered twice.
CREATE TABLE surface_events (
  dedupe_key  text PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now()
);
