-- Control plane v1: users, their surface identities, bots, connections, triggers, runs, usage.
-- Enumerations are text + CHECK (not Postgres enums) so later migrations can extend them easily.
-- Keep the CHECK lists in sync with packages/core/src/types.js (a test compares them).

CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name     text,
  plan             text NOT NULL DEFAULT 'free',
  profile_disk_id  text UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE identities (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  surface           text NOT NULL CHECK (surface IN ('slack', 'discord')),
  workspace_id      text NOT NULL DEFAULT '',
  external_user_id  text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (surface, workspace_id, external_user_id)
);
CREATE INDEX identities_user_id_idx ON identities (user_id);

CREATE TABLE bots (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  job           text NOT NULL DEFAULT '',
  disk_id       text UNIQUE,
  sandbox_id    text UNIQUE,
  home_channel  jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  UNIQUE (id, user_id)   -- target for composite FKs that pin a row to the bot's owner
);
-- A name is unique among a user's live bots; a deleted bot frees its name.
CREATE UNIQUE INDEX bots_user_name_live_idx ON bots (user_id, name) WHERE deleted_at IS NULL;

-- Tokens are never stored here: secret_ref names the vault entry injected at egress.
CREATE TABLE connections (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    text NOT NULL,
  secret_ref  text,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'error')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, provider),
  UNIQUE (id, user_id)
);

-- Which of a user's connections a bot may use. user_id is in both composite FKs, so a bot can only be
-- linked to a connection of its own user: provisioning trusts these rows to pick vault refs.
CREATE TABLE bot_connections (
  user_id        uuid NOT NULL,
  bot_id         uuid NOT NULL,
  connection_id  uuid NOT NULL,
  PRIMARY KEY (bot_id, connection_id),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (connection_id, user_id) REFERENCES connections (id, user_id) ON DELETE CASCADE
);
CREATE INDEX bot_connections_connection_idx ON bot_connections (connection_id);

CREATE TABLE triggers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_id       uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('message', 'schedule', 'task', 'watch')),
  spec         jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled      boolean NOT NULL DEFAULT true,
  next_run_at  timestamptz,
  last_hash    text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, bot_id)    -- target for runs: a run's trigger must belong to the same bot
);
CREATE INDEX triggers_due_idx ON triggers (next_run_at) WHERE enabled AND next_run_at IS NOT NULL;

-- user_id is denormalized from the bot (pinned by the composite FK) so usage rows can be tied to the
-- same user as their run. Deleting a trigger clears only trigger_id (SET NULL with a column list, PG 15+).
CREATE TABLE runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  bot_id        uuid NOT NULL,
  trigger_id    uuid,
  trigger_kind  text NOT NULL CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch')),
  event         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz,
  error         text,
  UNIQUE (id, user_id),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (trigger_id, bot_id) REFERENCES triggers (id, bot_id) ON DELETE SET NULL (trigger_id)
);
CREATE INDEX runs_bot_status_idx ON runs (bot_id, status, created_at);
-- One run at a time per bot: the database refuses a second 'running' row.
CREATE UNIQUE INDEX runs_one_running_per_bot_idx ON runs (bot_id) WHERE status = 'running';

-- Metering is charged to user_id, so bot_id and run_id must belong to that same user. When the bot or
-- run is deleted, only that reference is cleared and the usage row (and what it was charged) stays.
CREATE TABLE usage_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id      uuid,
  run_id      uuid,
  kind        text NOT NULL CHECK (kind IN ('model_tokens', 'sandbox_seconds', 'exec_calls', 'disk_bytes')),
  quantity    numeric NOT NULL CHECK (quantity >= 0),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE SET NULL (bot_id),
  FOREIGN KEY (run_id, user_id) REFERENCES runs (id, user_id) ON DELETE SET NULL (run_id)
);
CREATE INDEX usage_events_bot_idx ON usage_events (bot_id);
CREATE INDEX usage_events_run_idx ON usage_events (run_id);
CREATE INDEX usage_events_user_time_idx ON usage_events (user_id, recorded_at);
